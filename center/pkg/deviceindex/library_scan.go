package deviceindex

import (
	"context"
	"errors"
	"log"
	"os"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	indexMaxDepth     = 32
	indexMaxEntries   = 200000
	indexMaxFolders   = 60000
	indexMaxPathBytes = 32 << 20
)

// Device state is guarded by Device.mu. The generation changes when a
// connection changes or a device is retired. Never wait for the network
// while holding Device.mu, Hub.mu or the catalog scheduler lock.
type deviceIndexState struct {
	lastTransferProbe           time.Time
	epoch                       uint64
	pending, connected, retired bool
	probing                     bool
	scope                       scopePolicy
	cancel                      context.CancelFunc
	touched                     map[string]bool
}
type catalogIndexState struct {
	mu    sync.Mutex
	ctx   context.Context
	slots chan struct{}
}

func (c *Catalog) StartIndex(ctx context.Context) {
	c.idx.mu.Lock()
	if c.idx.ctx != nil {
		c.idx.mu.Unlock()
		return
	}
	c.idx.ctx = ctx
	c.idx.mu.Unlock()
	// The context only bounds explicit refreshes. No periodic work, including
	// when the center runs for days or a device repeatedly reconnects.
}
func (c *Catalog) RequestIndex(id string) error {
	if id != "" {
		d := c.Find(id)
		if d == nil {
			return ErrPath
		}
		c.queueIndex(d)
	} else {
		for _, d := range c.All() {
			c.queueIndex(d)
		}
	}
	return nil
}

// A click while a pass is running coalesces into that pass, never an
// unbounded backlog. At most two devices walk their trees concurrently.
func (c *Catalog) queueIndex(d *Device) {
	c.idx.mu.Lock()
	if c.idx.slots == nil {
		c.idx.slots = make(chan struct{}, 2)
	}
	slots, parent := c.idx.slots, c.idx.ctx
	c.idx.mu.Unlock()
	if parent == nil {
		parent = context.Background()
	}
	d.mu.Lock()
	if d.idx.retired || d.idx.pending || parent.Err() != nil ||
		d.remote != nil && d.remote.spec.Kind == "agent" && !d.idx.connected {
		d.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parent)
	d.idx.cancel = cancel
	d.idx.pending = true
	epoch := d.idx.epoch
	d.mu.Unlock()
	go func() {
		defer func() {
			cancel()
			d.mu.Lock()
			if epoch == d.idx.epoch {
				d.idx.pending = false
				d.idx.cancel = nil
				d.idx.touched = nil
			}
			d.mu.Unlock()
		}()
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		case <-ctx.Done():
			return
		}
		if ctx.Err() != nil {
			return
		}
		if d.remote == nil {
			_ = d.Refresh(ctx)
			return
		}
		d.backgroundScan(ctx, epoch)
	}()
}

func (d *Device) markDisconnected() {
	d.mu.Lock()
	d.online = false
	d.idx.connected = false
	if d.idx.cancel != nil {
		d.idx.cancel()
	}
	d.mu.Unlock()
}

func pathDirOf(p string) string {
	if i := strings.LastIndexByte(p, '/'); i >= 0 {
		return p[:i]
	}
	return ""
}
func entryBefore(a, b Entry) bool {
	if a.Dir != b.Dir {
		return a.Dir
	}
	return a.Path < b.Path
}

// Replace only successfully enumerated directories. Descendants survive an
// incomplete pass, except when an ancestor was removed or became a file.
func mergeRemote(old, part *snapshot, skip map[string]bool, complete bool) *snapshot {
	for dir := range skip {
		delete(part.scanned, dir)
	}
	fresh := part.Entries[:0]
	dirs := map[string]bool{}
	for _, e := range part.Entries {
		if !part.scanned[pathDirOf(e.Path)] {
			continue
		}
		if e.Dir {
			dirs[e.Path] = true
		}
		fresh = append(fresh, e)
	}
	if part.self != nil {
		fresh = append(fresh, *part.self)
	}
	dead := map[string]bool{}
	for parent := range part.scanned {
		for _, i := range old.children[parent] {
			e := old.Entries[i]
			if e.Dir && !dirs[e.Path] {
				dead[e.Path] = true
			}
		}
	}
	// If an interactive browse observed a newer deletion, a late batch
	// must not insert the older descendants again.
	if len(skip) != 0 {
		// Walk each bounded path once. Traversing the whole batch for each
		// directory touched by the UI can otherwise stall large scans.
		checked := map[string]bool{}
		for _, e := range fresh {
			for p := pathDirOf(e.Path); p != "" && !checked[p]; p = pathDirOf(p) {
				checked[p] = true
				if skip[pathDirOf(p)] {
					if i, ok := old.paths[p]; !ok || !old.Entries[i].Dir {
						dead[p] = true
					}
				}
			}
		}
	}
	underDeleted := func(p string) bool {
		if len(dead) == 0 {
			return false
		}
		for p = pathDirOf(p); p != ""; p = pathDirOf(p) {
			if dead[p] {
				return true
			}
		}
		return false
	}
	sort.Slice(fresh, func(i, j int) bool { return entryBefore(fresh[i], fresh[j]) })
	merged := &snapshot{Last: part.Last, Spaces: old.Spaces, Partial: part.Partial || !complete && old.Partial}
	if part.scanned[""] {
		merged.Spaces = part.Spaces
	}
	merged.Entries = make([]Entry, 0, len(old.Entries)+len(fresh))
	add := func(e Entry) {
		if !underDeleted(e.Path) {
			merged.Entries = append(merged.Entries, e)
		}
	}
	i := 0
	for _, e := range old.Entries {
		if part.scanned[pathDirOf(e.Path)] || part.self != nil && part.self.Path == e.Path {
			continue
		}
		for i < len(fresh) && entryBefore(fresh[i], e) {
			add(fresh[i])
			i++
		}
		add(e)
	}
	for ; i < len(fresh); i++ {
		add(fresh[i])
	}
	merged.rebuild(true)
	return merged
}

// The caller serializes publishers with scanLock. Snapshot construction and
// sorting are deliberately outside mu, so all searches can continue.
func (d *Device) publishRemote(epoch uint64, part *snapshot, background, complete bool) bool {
	d.mu.Lock()
	old := d.data
	var skip map[string]bool
	if background && epoch == d.idx.epoch {
		// scanLock excludes interactive publication. Keep these newer
		// observations across all batches of this traversal.
		skip = d.idx.touched
	}
	d.mu.Unlock()
	next := old
	changed := background || old.Last.IsZero()
	if !background {
		for dir := range part.scanned {
			if len(part.scanned) > 1 || !sameFolder(old, dir, part.Entries) {
				changed = true
			}
		}
		if e := part.self; e != nil {
			if i, ok := old.paths[e.Path]; !ok || old.Entries[i] != *e {
				changed = true
			}
		}
		// A newly discovered directory is not proof that its subtree
		// has been indexed. A full, successful manual pass clears this.
		for _, e := range part.Entries {
			if i, ok := old.paths[e.Path]; e.Dir && !part.scanned[e.Path] && (!ok || !old.Entries[i].Dir) {
				part.Partial = true
				break
			}
		}
	}
	if changed {
		next = mergeRemote(old, part, skip, complete)
	} else if part.scanned[""] && !slices.Equal(old.Spaces, part.Spaces) {
		// Changes in free space alone do not dirty a directory snapshot.
		copy := *old
		copy.Spaces = part.Spaces
		next = &copy
		for i, sp := range part.Spaces {
			if i >= len(old.Spaces) || sp.ReadOnly != old.Spaces[i].ReadOnly || sp.Path != old.Spaces[i].Path {
				changed = true
				break
			}
		}
	}
	d.mu.Lock()
	if epoch != d.idx.epoch || d.idx.retired || d.data != old || d.remote != nil && d.remote.spec.Kind == "agent" && !d.idx.connected {
		d.mu.Unlock()
		return false
	}
	if !background && d.idx.touched != nil {
		for dir := range part.scanned {
			d.idx.touched[dir] = true
		}
	}
	d.data = next
	d.online = true
	d.mu.Unlock()
	if !background && changed {
		if d.remote == nil {
			if err := d.saveLocalSnapshot(next); err != nil {
				log.Printf("[library] %s: unable to persist local snapshot: %v", d.ID, err)
			}
		} else {
			d.persistSnapshot()
		}
	}
	return true
}

// Background scans never take scanLock across I/O or throttling. Publish
// batches, not one full copy of the index for each visited directory.
func (d *Device) backgroundScan(ctx context.Context, epoch uint64) {
	d.mu.Lock()
	if epoch != d.idx.epoch || d.idx.retired {
		d.mu.Unlock()
		return
	}
	pol := d.idx.scope
	d.idx.touched = map[string]bool{}
	d.mu.Unlock()
	r, err := d.root()
	if err != nil {
		d.failedRoot(epoch, err)
		return
	}
	defer r.Close()
	// No more than one traversal of each reachable directory per pass.
	todo := []string{""}
	seen := map[string]bool{"": true}
	partial := false
	count, bytes := 0, 0
	part := &snapshot{scanned: map[string]bool{}}
	last := time.Now()
	for i := 0; i < len(todo); i++ {
		if ctx.Err() != nil {
			return
		}
		dir := todo[i]
		readCtx, cancel := context.WithTimeout(ctx, 18*time.Second)
		entries, err := listOneLevel(readCtx, r, pol, dir)
		cancel()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			if dir == "" {
				d.failedRoot(epoch, err)
				return
			}
			partial = true
			if errors.Is(err, os.ErrPermission) || errors.Is(err, os.ErrNotExist) || errors.Is(err, ErrDenied) || errors.Is(err, ErrPath) {
				part.scanned[dir] = true
			}
		} else {
			for _, e := range entries {
				bytes += len(e.Path)
			}
			count += len(entries)
			if count > indexMaxEntries || bytes > indexMaxPathBytes {
				// Do not treat a truncated listing as proof of deletion.
				partial = true
				todo = todo[:i+1]
			} else {
				part.scanned[dir] = true
				part.Entries = append(part.Entries, entries...)
				if dir == "" {
					d.updateSpace(r, part)
				}
				for _, e := range entries {
					if !e.Dir || seen[e.Path] {
						continue
					}
					if len(todo) >= indexMaxFolders || strings.Count(e.Path, "/") >= indexMaxDepth {
						partial = true
						continue
					}
					todo = append(todo, e.Path)
					seen[e.Path] = true
				}
			}
		}
		end := i+1 == len(todo)
		if end || i == 0 && len(todo) > 40 || len(part.Entries) >= 16000 || time.Since(last) > 15*time.Second {
			part.Last = time.Now().UTC()
			part.Partial = partial || !end
			d.scanLock.Lock()
			ok := ctx.Err() == nil && d.publishRemote(epoch, part, true, end)
			d.scanLock.Unlock()
			if !ok {
				return
			}
			if end || time.Since(last) > 15*time.Second {
				d.persistSnapshot()
			}
			part = &snapshot{scanned: map[string]bool{}}
			last = time.Now()
		}
		if !end {
			select {
			case <-ctx.Done():
				return
			case <-time.After(15 * time.Millisecond):
			}
		}
	}
}

func (d *Device) failedRoot(epoch uint64, err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	d.mu.Lock()
	if epoch == d.idx.epoch && !d.idx.retired {
		d.online = false
	}
	d.mu.Unlock()
	if !errors.Is(err, ErrChanged) {
		log.Printf("[library] %s: keeping the last verified snapshot: %v", d.ID, err)
	}
}

// Link agents call us on reconnect. A direct SFTP NAS has no such callback.
// A waiting delivery may check reachability, never enqueue a tree walk.
// A single probe is shared by every pending transfer to this device.
func (c *Catalog) probeForTransfer(d *Device) {
	if d == nil || d.remote != nil && d.remote.spec.Kind == "agent" {
		return
	}
	d.mu.Lock()
	if d.online || d.idx.retired || d.idx.pending || d.idx.probing || time.Since(d.idx.lastTransferProbe) < 5*time.Second {
		d.mu.Unlock()
		return
	}
	d.idx.probing = true
	d.idx.lastTransferProbe = time.Now()
	d.mu.Unlock()
	go func() {
		defer func() {
			d.mu.Lock()
			d.idx.probing = false
			d.mu.Unlock()
		}()
		d.probeRoot(d.indexView())
	}()
}
