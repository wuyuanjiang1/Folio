package deviceindex

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"log"
	"net"
	"reflect"
	"strings"
	"time"

	"github.com/pkg/sftp"
)

// Separate ALPN from legacy agents and viewers. An older hub can never
// accidentally interpret the inventory as SFTP requests or grant access.
const diskProtocol = "cloudreve-managed-disks/1"
const capacityPath = "/.link-capacity/"

type ManagedDisk struct {
	LocalPool
	System bool     `json:"system"`
	Roots  []string `json:"roots"`
	// One byte per root: '-' disabled, 'r' read-only, 'w' read/write.
	// This transient ceiling is independent of the hub's stored disk grant.
	// Absence identifies a legacy agent with whole-disk permissions.
	Limits string `json:"limits,omitempty"`
}
type DiskPlan struct {
	Revision string
	Selected []LocalChoice
	Disks    []ManagedDisk
}
type DiskSettings struct {
	Revision string        `json:"revision"`
	Pools    []ManagedDisk `json:"pools"`
	Online   bool          `json:"online"`
}
type DiskChange struct {
	LocalChange
	ConfirmWrite bool `json:"confirmWrite"`
}

func validLimits(p ManagedDisk, limits string) bool {
	return len(limits) == len(p.Roots) && strings.Trim(limits, "-rw") == "" &&
		(p.CanWrite || !strings.Contains(limits, "w"))
}

func validateDisks(pools []ManagedDisk) bool {
	if len(pools) == 0 || len(pools) > 6 {
		return false
	}
	ids := map[string]bool{}
	names := map[string]bool{}
	for _, p := range pools {
		name := strings.ToLower(p.Name)
		if !validID.MatchString(p.ID) || !strings.HasPrefix(p.ID, "disk-") || ids[p.ID] || !valid(p.Name) || !safe(p.Name) || names[name] || p.Enabled || p.Writable || p.Free > p.Total || p.Available && p.Total == 0 || len(p.Name) > 96 || len(p.Roots) < 1 || len(p.Roots) > 24 {
			return false
		}
		if p.Path != "/" && (!strings.HasPrefix(p.Path, "/") || !valid(strings.TrimPrefix(p.Path, "/"))) {
			return false
		}
		if p.Limits != "" && !validLimits(p, p.Limits) {
			return false
		}
		for i, r := range p.Roots {
			if len(r) > 256 || !strings.HasPrefix(r, "/") || !valid(strings.TrimPrefix(r, "/")) {
				return false
			}
			for _, other := range p.Roots[:i] {
				if r == other || strings.HasPrefix(r, other+"/") || strings.HasPrefix(other, r+"/") {
					return false
				}
			}
		}
		ids[p.ID], names[name] = true, true
	}
	return true
}

func applyPlan(raw []ManagedDisk, plan *DiskPlan) []ManagedDisk {
	disks := append([]ManagedDisk(nil), raw...)
	if plan == nil {
		return disks
	}
	for i, p := range disks {
		for _, a := range plan.Selected {
			if a.ID == p.ID && sameDefinition(p, plan.Disks) {
				disks[i].Enabled = true
				disks[i].Writable = a.Writable
				break
			}
		}
	}
	return disks
}
func sameDefinition(p ManagedDisk, old []ManagedDisk) bool {
	for _, o := range old {
		if o.ID == p.ID {
			return p.Name == o.Name && p.Path == o.Path && p.System == o.System && reflect.DeepEqual(p.Roots, o.Roots)
		}
	}
	return false
}
func activePlan(raw []ManagedDisk, plan *DiskPlan) []LocalChoice {
	choices := []LocalChoice{}
	for _, p := range applyPlan(raw, plan) {
		// A scoped agent needs the actual hub selection, even when a local
		// restriction reduces write access to read-only or nothing.
		if p.Enabled && p.Available && (!p.Writable || p.CanWrite || p.Limits != "") {
			choices = append(choices, LocalChoice{ID: p.ID, Writable: p.Writable})
		}
	}
	return choices
}

// Effective returns the live view for file browsers. Keep the unfiltered
// inventory and the hub grant in ManagedSettings for explicit administration.
func (s DiskSettings) Effective() []ManagedDisk {
	items := append([]ManagedDisk(nil), s.Pools...)
	for i, p := range items {
		if p.Limits == "" {
			continue
		}
		view := &items[i]
		view.Roots, view.Limits, view.CanWrite = []string{}, "", false
		if s.Online && p.Available && p.Enabled && validLimits(p, p.Limits) {
			for j, root := range p.Roots {
				mode := p.Limits[j]
				if mode == '-' {
					continue
				}
				if !p.Writable {
					mode = 'r'
				}
				view.Roots = append(view.Roots, root)
				view.Limits += string(mode)
				view.CanWrite = view.CanWrite || mode == 'w'
			}
		}
		view.Enabled = len(view.Roots) > 0
		view.Writable = view.CanWrite
	}
	return items
}
func (d *Device) diskSettings() DiskSettings {
	r := d.remote
	if r == nil || r.spec.Kind != "agent" {
		return DiskSettings{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	list := r.disks
	plan := r.spec.Plan
	if len(list) == 0 && plan != nil {
		list = plan.Disks
	}
	if len(list) == 0 {
		return DiskSettings{}
	}
	items := applyPlan(list, plan)
	online := r.agent != nil && !r.revoked
	// A capacity change is not a permission change.
	def := append([]ManagedDisk(nil), items...)
	for i := range def {
		def[i].Total = 0
		def[i].Free = 0
	}
	epoch := ""
	if plan != nil {
		epoch = plan.Revision
	}
	data, _ := json.Marshal([]any{d.ID, epoch, def, online})
	return DiskSettings{Revision: digest(data), Pools: items, Online: online}
}

func (c *Catalog) ManagedSettings(id string) (DiskSettings, error) {
	d := c.Find(id)
	if d == nil {
		return DiskSettings{}, ErrPath
	}
	// Capacity for disabled volumes is only needed when opening this
	// settings panel. The connection heartbeat must not wake every disk.
	if r := d.remote; r != nil {
		r.mu.Lock()
		cl := r.agent
		r.mu.Unlock()
		if cl != nil {
			d.updateDiskStats(cl)
		}
	}
	s := d.diskSettings()
	if len(s.Pools) == 0 {
		return DiskSettings{}, ErrDenied
	}
	return s, nil
}

// Keep a device's pairing identity and viewer ACL unchanged. The encrypted
// plan is committed before the old session is retired. Reconnect always
// negotiates the latest plan and the node checks it against its local list.
func (c *Catalog) SetManaged(id string, req DiskChange) error {
	h := c.hub
	if h == nil || req.Selected == nil {
		return ErrDenied
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	old := h.items[id]
	if old == nil || old.remote.spec.Kind != "agent" || old.remote.spec.Writable {
		return ErrDenied
	}
	if !old.writer.TryLock() {
		return ErrBusy
	}
	defer old.writer.Unlock()
	s := old.diskSettings()
	if s.Revision == "" || s.Revision != req.Revision {
		return ErrChanged
	}
	seen := map[string]bool{}
	for _, a := range req.Selected {
		if seen[a.ID] || a.Writable && !req.ConfirmWrite {
			return ErrDenied
		}
		found := false
		for _, p := range s.Pools {
			if p.ID == a.ID && s.Online && p.Available && (!a.Writable || p.CanWrite) {
				found = true
				break
			}
		}
		if !found {
			return ErrDenied
		}
		seen[a.ID] = true
	}
	raw := append([]ManagedDisk(nil), s.Pools...)
	for i := range raw {
		raw[i].Enabled = false
		raw[i].Writable = false
		raw[i].Limits = ""
	}
	spec := old.remote.spec
	spec.Plan = &DiskPlan{Revision: key(), Disks: raw, Selected: append([]LocalChoice{}, req.Selected...)}
	fresh := newRemote(spec)
	fresh.owner = old.owner
	h.items[id] = fresh
	if e := h.save(); e != nil {
		h.items[id] = old
		return e
	}
	r := old.remote
	r.mu.Lock()
	r.revoked = true
	if err := old.resetIndex(true, scopePolicy{}); err != nil {
		log.Printf("[library] %s: failed to remove old cache: %v", old.ID, err)
	}
	cl := r.agent
	r.mu.Unlock()
	if cl != nil {
		cl.Close()
	}
	return nil
}

func negotiateDisks(conn net.Conn, d *Device) ([]ManagedDisk, error) {
	var disks []ManagedDisk
	if err := readFrame(conn, &disks); err != nil || !validateDisks(disks) {
		return nil, ErrDenied
	}
	choices := activePlan(disks, d.remote.spec.Plan)
	if err := sendFrame(conn, choices); err != nil {
		return nil, err
	}
	var accepted bool
	if err := readFrame(conn, &accepted); err != nil || !accepted {
		return nil, ErrDenied
	}
	// Invalidate offline metadata as soon as the node accepts a new scoped
	// policy, even if establishing its SFTP connection subsequently fails.
	r := d.remote
	r.mu.Lock()
	if r.revoked {
		r.mu.Unlock()
		return nil, ErrDenied
	}
	old := r.agent
	r.agent = nil
	err := d.resetIndex(false, effectiveScope(disks, r.spec.Plan))
	r.mu.Unlock()
	if old != nil {
		old.Close()
	}
	if err != nil {
		return nil, err
	}
	return disks, nil
}

func (d *Device) updateDiskStats(cl *sftp.Client) {
	r := d.remote
	r.mu.Lock()
	list := append([]ManagedDisk(nil), r.disks...)
	r.mu.Unlock()
	if len(list) == 0 {
		return
	}
	for i, p := range list {
		st, err := cl.StatVFS(capacityPath + p.ID)
		if sp, ok := asSpace(st, "", map[uint64]int{}); ok && err == nil {
			list[i].Total, list[i].Free, list[i].Available = sp.Total, sp.Free, true
		} else {
			list[i].Available = false
		}
	}
	r.mu.Lock()
	if r.agent == cl && !r.revoked {
		r.disks = list
	}
	r.mu.Unlock()
}

// The network process has no access to exported directories. It forwards
// only the inventory and grant frames, then relays the existing SFTP channel.
// Pairing credentials are never sent to the local filesystem adapter.
func (l Link) ServeManaged(ctx context.Context, socket string, ready func(int)) error {
	return l.serveManaged(ctx, socket, nil, func(selected []LocalChoice) {
		if ready != nil {
			ready(len(selected))
		}
	})
}

// ManagedPolicy only sees the adapter inventory and the authenticated hub
// selection. Local controls cannot replace the hub's selection or disk paths.
type ManagedPolicy struct {
	Limits    func([]ManagedDisk) ([]string, error)
	Authorize func([]LocalChoice) error
	Ready     func([]LocalChoice)
}

func (l Link) ServeManagedPolicy(ctx context.Context, socket string, policy ManagedPolicy) error {
	if policy.Limits == nil {
		return ErrDenied
	}
	return l.serveManaged(ctx, socket, &policy, policy.Ready)
}

func readManagedInventory(local net.Conn, scoped bool) ([]ManagedDisk, error) {
	var disks []ManagedDisk
	if readFrame(local, &disks) != nil || !validateDisks(disks) {
		return nil, ErrDenied
	}
	for i, disk := range disks {
		if scoped && disk.Limits == "" {
			return nil, ErrDenied
		}
		if !scoped {
			// Keep the original inventory on the legacy network protocol.
			disks[i].Limits = ""
		}
	}
	return disks, nil
}

// ManagedInventory supports local administration while the hub is offline.
// Closing without sending a selection opens no file service on the adapter.
func ManagedInventory(ctx context.Context, socket string) ([]ManagedDisk, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	local, err := (&net.Dialer{}).DialContext(ctx, "unix", socket)
	if err != nil {
		return nil, err
	}
	defer local.Close()
	stop := context.AfterFunc(ctx, func() { local.Close() })
	defer stop()
	return readManagedInventory(local, true)
}

func validSelection(disks []ManagedDisk, selected []LocalChoice) bool {
	if selected == nil {
		return false
	}
	available := make(map[string]bool)
	for _, p := range disks {
		available[p.ID] = p.Available
	}
	for _, c := range selected {
		if !available[c.ID] {
			return false
		}
		delete(available, c.ID)
	}
	return true
}

func (l Link) serveManaged(ctx context.Context, socket string, policy *ManagedPolicy, ready func([]LocalChoice)) error {
	if l.Writable || l.Folder != "" || l.ID == "" || len(l.Secret) != 64 || socket == "" {
		return ErrDenied
	}
	cfg := l.tlsConfig()
	cfg.NextProtos = []string{diskProtocol}
	dialer := tls.Dialer{NetDialer: &net.Dialer{Timeout: 8 * time.Second}, Config: cfg}
	c, err := dialer.DialContext(ctx, "tcp", l.Address)
	if err != nil {
		return err
	}
	conn := c.(*tls.Conn)
	defer conn.Close()
	stopRemote := context.AfterFunc(ctx, func() { conn.NetConn().Close() })
	defer stopRemote()
	if conn.ConnectionState().NegotiatedProtocol != diskProtocol {
		return ErrDenied
	}
	conn.SetDeadline(time.Now().Add(15 * time.Second))
	lanTag := key() + key()
	if err = sendFrame(conn, hello{LAN: lanTag, ID: l.ID, Secret: l.Secret}); err != nil {
		return err
	}
	var id string
	if err = readFrame(conn, &id); err != nil {
		return err
	}
	if id != l.ID {
		return ErrUnpaired
	}
	local, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", socket)
	if err != nil {
		return err
	}
	defer local.Close()
	stopLocal := context.AfterFunc(ctx, func() { local.Close() })
	defer stopLocal()
	local.SetDeadline(time.Now().Add(10 * time.Second))
	disks, err := readManagedInventory(local, policy != nil)
	if err != nil {
		return err
	}
	var limits []string
	if policy != nil {
		report := append([]ManagedDisk(nil), disks...)
		for i := range report {
			report[i].Roots = append([]string(nil), disks[i].Roots...)
		}
		limits, err = policy.Limits(report)
		if err != nil {
			return err
		}
		if !checkScopeLimits(disks, limits) {
			return ErrDenied
		}
		for i := range disks {
			disks[i].Limits = limits[i]
		}
	}
	if err = sendFrame(conn, disks); err != nil {
		return err
	}
	var selected []LocalChoice
	if err = readFrame(conn, &selected); err != nil || !validSelection(disks, selected) {
		return ErrDenied
	}
	var req any = selected
	if policy != nil {
		if policy.Authorize != nil {
			if err = policy.Authorize(append([]LocalChoice{}, selected...)); err != nil {
				return err
			}
		}
		req = scopedRequest{Version: 1, Selected: selected, Limits: limits}
	}
	if err = sendFrame(local, req); err != nil {
		return err
	}
	var accepted bool
	if err = readFrame(local, &accepted); err != nil || !accepted {
		return ErrDenied
	}
	if err = sendFrame(conn, true); err != nil {
		return err
	}
	conn.SetDeadline(time.Time{})
	local.SetDeadline(time.Time{})
	stopLAN := l.startLAN(ctx, lanTag, managedLAN(socket, disks, req, policy != nil))
	defer stopLAN()
	if ready != nil {
		ready(selected)
	}
	done := make(chan error, 2)
	go func() { _, e := io.Copy(local, timedConn{conn}); done <- e }()
	go func() { _, e := io.Copy(timedConn{conn}, local); done <- e }()
	// The cancellation callbacks close both endpoints, including during the
	// handshake. Wait for both pumps before a replacement session can open.
	err = <-done
	local.Close()
	conn.NetConn().Close()
	<-done
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}
