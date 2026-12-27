package deviceindex

import (
	"encoding/json"
	"github.com/pkg/sftp"
	"log"
	"net"
	"os"
	"time"
)

// Only these IDs and a boolean permission cross the web boundary.
type LocalChoice struct {
	ID       string `json:"id"`
	Writable bool   `json:"writable"`
}
type LocalChange struct {
	Revision string        `json:"revision"`
	Selected []LocalChoice `json:"selected"`
}
type LocalPool struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Path      string `json:"path"`
	Total     uint64 `json:"total"`
	Free      uint64 `json:"free"`
	Available bool   `json:"available"`
	CanWrite  bool   `json:"canWrite"`
	Enabled   bool   `json:"enabled"`
	Writable  bool   `json:"writable"`
}
type LocalSettings struct {
	Revision string      `json:"revision"`
	Pools    []LocalPool `json:"pools"`
}
type nasRequest struct {
	ID       string
	Writable bool
}

func nasDial(req nasRequest) (net.Conn, error) {
	address := os.Getenv("CR_LOCAL_SOCKET")
	if address == "" {
		return nil, ErrDenied
	}
	c, err := net.DialTimeout("unix", address, 3*time.Second)
	if err != nil {
		return nil, err
	}
	c.SetDeadline(time.Now().Add(6 * time.Second))
	if err = sendFrame(c, req); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}
func localClient(s Spec) (*storage, error) {
	c, e := nasDial(nasRequest{s.ID, s.Writable})
	if e != nil {
		return nil, e
	}
	var allowed bool
	if readFrame(c, &allowed) != nil || !allowed {
		c.Close()
		return nil, ErrDenied
	}
	client, e := sftp.NewClientPipe(c, c)
	if e != nil {
		c.Close()
		return nil, e
	}
	c.SetDeadline(time.Time{})
	return &storage{client: client, base: "/", local: c}, nil
}
func localPools() ([]LocalPool, error) {
	c, e := nasDial(nasRequest{})
	if e != nil {
		return nil, e
	}
	defer c.Close()
	var pools []LocalPool
	if e = readFrame(c, &pools); e != nil {
		return nil, e
	}
	return pools, nil
}
func (h *Hub) localSettings(pools []LocalPool) LocalSettings {
	version := []any{}
	for i := range pools {
		p := &pools[i]
		d := h.items[p.ID]
		if d != nil && d.remote.spec.Kind == "local" {
			p.Enabled = true
			p.Writable = d.Writable
		}
		version = append(version, []any{p.ID, p.Path, p.Enabled, p.Writable, p.Available, p.CanWrite})
	}
	b, _ := json.Marshal(version)
	return LocalSettings{digest(b), pools}
}
func (c *Catalog) LocalSettings() (LocalSettings, error) {
	pools, e := localPools()
	if e != nil {
		return LocalSettings{}, e
	}
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.localSettings(pools), nil
}
func (c *Catalog) SetLocal(req LocalChange) (string, error) {
	if req.Selected == nil {
		return "", ErrDenied
	}
	pools, err := localPools()
	if err != nil {
		return "", err
	}
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.localSettings(pools).Revision != req.Revision {
		return "", ErrChanged
	}
	proposed := map[string]bool{}
	for _, v := range req.Selected {
		if _, ok := proposed[v.ID]; ok {
			return "", ErrDenied
		}
		proposed[v.ID] = v.Writable
	}
	// Stage all changes first. No partial updates, even on disk or permission failures.
	next := make(map[string]*Device, len(h.items))
	for k, v := range h.items {
		next[k] = v
	}
	var added, retired []*Device
	focus := ""
	for _, p := range pools {
		write, enabled := proposed[p.ID]
		delete(proposed, p.ID)
		if enabled && focus == "" {
			focus = p.ID
		}
		if enabled == p.Enabled && write == p.Writable {
			continue
		}
		for _, d := range c.Devices {
			if d.ID == p.ID {
				return "", ErrExists
			}
		}
		if old := next[p.ID]; old != nil {
			if old.remote.spec.Kind != "local" {
				return "", ErrExists
			}
			if !old.writer.TryLock() {
				return "", ErrBusy
			}
			defer old.writer.Unlock()
			retired = append(retired, old)
			delete(next, p.ID)
		}
		if enabled {
			if !p.Available || write && !p.CanWrite {
				return "", ErrDenied
			}
			d := newRemote(Spec{ID: p.ID, Kind: "local", Name: p.Name, Writable: write})
			d.owner = c
			next[p.ID] = d
			added = append(added, d)
		}
	}
	if len(proposed) != 0 {
		return "", ErrDenied
	}
	if len(added)+len(retired) == 0 {
		return focus, nil
	}
	old := h.items
	h.items = next
	if err = h.save(); err != nil {
		h.items = old
		return "", err
	}
	if len(retired) > 0 {
		h.disconnectViewers("")
	}
	for _, d := range retired {
		d.remote.mu.Lock()
		d.remote.revoked = true
		if err := d.resetIndex(true, scopePolicy{}); err != nil {
			log.Printf("[library] %s: failed to remove old cache: %v", d.ID, err)
		}
		d.remote.mu.Unlock()
	}
	for _, d := range added {
		go c.refreshRemote(d)
	}
	if len(added) > 0 {
		focus = added[0].ID
	}
	return focus, nil
}
