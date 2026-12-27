package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"

	di "isletdrive.local/core/pkg/deviceindex"
)

// The HTTP surface accepts opaque IDs only. All names, paths, physical
// capabilities and center grants are obtained from authenticated services.
type nodeRule struct {
	ID   string `json:"id"`
	Mode string `json:"mode"`
}

type nodeChange struct {
	Revision     string     `json:"revision"`
	Paused       *bool      `json:"paused,omitempty"`
	Roots        []nodeRule `json:"roots"`
	ConfirmWrite bool       `json:"confirmWrite,omitempty"`
}

type nodeRoot struct {
	nodeRule
	Path      string `json:"path"`
	CanWrite  bool   `json:"canWrite"`
	Effective string `json:"effective"`
}

type nodeDisk struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	Path      string     `json:"path"`
	System    bool       `json:"system"`
	Available bool       `json:"available"`
	Total     uint64     `json:"total"`
	Free      uint64     `json:"free"`
	Center    string     `json:"center"`
	Roots     []nodeRoot `json:"roots"`
}

type nodeStatus struct {
	Revision  string     `json:"revision"`
	Online    bool       `json:"online"`
	Adapter   bool       `json:"adapter"`
	Paused    bool       `json:"paused"`
	Inherited bool       `json:"inherited"`
	Pending   bool       `json:"pending"`
	Reconfirm bool       `json:"reconfirm"`
	Disks     []nodeDisk `json:"disks"`
}

type nodePolicy struct {
	Version   int        `json:"version"`
	Nonce     string     `json:"nonce"`
	Paused    bool       `json:"paused"`
	Inherited bool       `json:"inherited"`
	Pending   bool       `json:"pending"`
	Roots     []nodeRule `json:"roots"`
}

func (p nodePolicy) requiresConfirmation() bool {
	if p.Pending {
		return true
	}
	for _, r := range p.Roots {
		if r.Mode == "rw" {
			return true
		}
	}
	return false
}

type nodeAttempt struct {
	cancel context.CancelFunc
	done   chan struct{}
}

type nodeController struct {
	mu       sync.Mutex
	file     string
	policy   nodePolicy
	disks    []di.ManagedDisk
	adapter  bool
	online   bool
	selected []di.LocalChoice
	current  *nodeAttempt
	changed  chan struct{}
}

func newNodeController(dir string, inherit bool) (*nodeController, error) {
	st, err := os.Stat(dir)
	if !filepath.IsAbs(dir) || filepath.Clean(dir) == "/" || err != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return nil, di.ErrDenied
	}
	c := &nodeController{file: filepath.Join(dir, "shares.json"), changed: make(chan struct{}, 1)}
	p, err := readNodePolicy(c.file)
	if os.IsNotExist(err) {
		err = c.saveLocked(nodePolicy{Version: 1, Inherited: inherit, Pending: inherit, Roots: []nodeRule{}})
	} else if err == nil {
		c.policy = p
	}
	if err != nil {
		return nil, err
	}
	return c, nil
}

func nodeDigest(v any) string {
	b, _ := json.Marshal(v)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:16])
}

func rootID(p di.ManagedDisk, root string) string {
	return nodeDigest([]any{p.ID, p.Name, p.Path, p.System, p.Roots, root})
}

func validRuleID(id string) bool {
	_, err := hex.DecodeString(id)
	return len(id) == 32 && err == nil
}

func validRuleMode(mode string) bool {
	return mode == "off" || mode == "ro" || mode == "rw"
}

func readNodePolicy(file string) (nodePolicy, error) {
	var p nodePolicy
	st, err := os.Lstat(file)
	if err != nil {
		return p, err
	}
	if !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Size() > 32768 {
		return p, di.ErrDenied
	}
	b, err := os.ReadFile(file)
	if err != nil || json.Unmarshal(b, &p) != nil || p.Version != 1 || !validRuleID(p.Nonce) ||
		p.Roots == nil || len(p.Roots) > 6*24 || p.Pending && (!p.Inherited || len(p.Roots) != 0) {
		return nodePolicy{}, di.ErrDenied
	}
	// Only the daemon writes this file. Do not silently interpret a missing
	// pause flag, a duplicate key or an unknown future format as permission.
	canonical, _ := json.Marshal(p)
	if !bytes.Equal(canonical, bytes.TrimSpace(b)) {
		return nodePolicy{}, di.ErrDenied
	}
	seen := make(map[string]bool)
	for _, r := range p.Roots {
		if !validRuleID(r.ID) || seen[r.ID] || !validRuleMode(r.Mode) {
			return nodePolicy{}, di.ErrDenied
		}
		seen[r.ID] = true
	}
	return p, nil
}

// Publish a complete private policy before changing or retiring a session.
// An unexpected edit or replacement of the state file is never overwritten.
func (c *nodeController) saveLocked(p nodePolicy) error {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	p.Nonce = hex.EncodeToString(nonce[:])
	dir := filepath.Dir(c.file)
	f, err := os.CreateTemp(dir, ".new-shares-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(p)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if c.policy.Nonce == "" {
		err = os.Link(f.Name(), c.file)
	} else {
		old, e := readNodePolicy(c.file)
		if e != nil || nodeDigest(old) != nodeDigest(c.policy) {
			return di.ErrChanged
		}
		err = os.Rename(f.Name(), c.file)
	}
	if err != nil {
		return err
	}
	c.policy = p
	if d, e := os.Open(dir); e == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}

func selectedMode(id string, selected []di.LocalChoice) string {
	for _, grant := range selected {
		if grant.ID == id {
			if grant.Writable {
				return "rw"
			}
			return "ro"
		}
	}
	return "off"
}

func effectiveMode(local, center string, limit byte) string {
	if (local != "ro" && local != "rw") || (center != "ro" && center != "rw") || (limit != 'r' && limit != 'w') {
		return "off"
	}
	if local == "rw" && center == "rw" && limit == 'w' {
		return "rw"
	}
	return "ro"
}

func (c *nodeController) status() nodeStatus {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.statusLocked()
}

func (c *nodeController) statusLocked() nodeStatus {
	p := c.policy
	result := nodeStatus{Online: c.online, Adapter: c.adapter, Paused: p.Paused, Inherited: p.Inherited, Pending: p.Pending, Disks: []nodeDisk{}}
	result.Reconfirm = p.requiresConfirmation()
	modes := make(map[string]string)
	for _, r := range p.Roots {
		modes[r.ID] = r.Mode
	}
	// A capacity change or reconnect alone must not invalidate an edit.
	defs := append([]di.ManagedDisk(nil), c.disks...)
	for i, disk := range c.disks {
		defs[i].Total, defs[i].Free = 0, 0
		d := nodeDisk{ID: disk.ID, Name: disk.Name, Path: disk.Path, System: disk.System, Total: disk.Total, Free: disk.Free,
			Available: c.adapter && disk.Available, Center: selectedMode(disk.ID, c.selected)}
		for j, name := range disk.Roots {
			id := rootID(disk, name)
			mode := modes[id]
			if mode == "" {
				mode = "off"
			}
			r := nodeRoot{nodeRule: nodeRule{ID: id, Mode: mode}, Path: name, CanWrite: disk.Limits[j] == 'w', Effective: "off"}
			if d.Available && c.online && !p.Paused {
				r.Effective = effectiveMode(mode, d.Center, disk.Limits[j])
			}
			d.Roots = append(d.Roots, r)
		}
		result.Disks = append(result.Disks, d)
	}
	result.Revision = nodeDigest([]any{p.Nonce, c.adapter, defs})
	return result
}

func (c *nodeController) apply(req nodeChange) (nodeStatus, error) {
	c.mu.Lock()
	prev := c.statusLocked()
	if err := c.updateLocked(req, prev); err != nil {
		c.mu.Unlock()
		return prev, err
	}
	c.online, c.selected = false, nil
	attempt := c.current
	if attempt != nil {
		attempt.cancel()
	} else {
		select {
		case c.changed <- struct{}{}:
		default:
		}
	}
	c.mu.Unlock()
	// Never acknowledge a restriction while an earlier connection could
	// still relay requests. The connection loop also joins both copy pumps.
	if attempt != nil {
		<-attempt.done
	}
	return c.status(), nil
}

func (c *nodeController) updateLocked(req nodeChange, prev nodeStatus) error {
	if req.Revision != prev.Revision {
		return di.ErrChanged
	}
	if req.Paused == nil && req.Roots == nil {
		return di.ErrPath
	}
	next := c.policy
	if req.Paused != nil {
		next.Paused = *req.Paused
	}
	if req.Roots != nil {
		known := make(map[string]nodeRoot)
		available := make(map[string]bool)
		for _, d := range prev.Disks {
			for _, root := range d.Roots {
				known[root.ID] = root
				available[root.ID] = d.Available
			}
		}
		next.Roots = []nodeRule{}
		submitted := make(map[string]bool)
		for _, rule := range req.Roots {
			root, ok := known[rule.ID]
			if !ok || submitted[rule.ID] || !validRuleMode(rule.Mode) {
				return di.ErrPath
			}
			submitted[rule.ID] = true
			if !available[rule.ID] && rule.Mode != "off" && rule.Mode != root.Mode {
				return di.ErrDenied
			}
			if rule.Mode == "rw" && (!req.ConfirmWrite || !root.CanWrite && root.Mode != "rw") {
				return di.ErrDenied
			}
			if rule.Mode != "off" {
				next.Roots = append(next.Roots, rule)
			}
		}
		// A nonempty form edits the listed inventory. Do not silently lose
		// settings for an absent adapter or temporarily unavailable disk.
		// An explicit empty array is a deliberate revocation of all roots.
		if len(req.Roots) != 0 {
			for _, old := range c.policy.Roots {
				if !available[old.ID] && !submitted[old.ID] {
					next.Roots = append(next.Roots, old)
				}
			}
		}
		if len(next.Roots) > 6*24 {
			return di.ErrPath
		}
		next.Inherited, next.Pending = false, false
	}
	if c.policy.Paused && !next.Paused && !req.ConfirmWrite && next.requiresConfirmation() {
		return di.ErrDenied
	}
	return c.saveLocked(next)
}

// Explicit one-time migration. Wait for a real center response before
// freezing the exact scope and mode of every previously authorized root.
var errReplan = errors.New("local share policy initialized")

func (c *nodeController) authorize(ctx context.Context, selected []di.LocalChoice) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !c.policy.Pending {
		return nil
	}
	if selected == nil || !c.adapter || len(c.disks) == 0 {
		return di.ErrDenied
	}
	p := c.policy
	p.Pending = false
	for _, d := range c.disks {
		center := selectedMode(d.ID, selected)
		for j, name := range d.Roots {
			mode := effectiveMode("rw", center, d.Limits[j])
			if mode != "off" {
				p.Roots = append(p.Roots, nodeRule{ID: rootID(d, name), Mode: mode})
			}
		}
	}
	if err := c.saveLocked(p); err != nil {
		return err
	}
	// Retry with the just-frozen policy. The provisional session never
	// opens a path or advertises an unconfirmed write permission.
	return errReplan
}
