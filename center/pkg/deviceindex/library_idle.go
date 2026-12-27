package deviceindex

import (
	"context"
	"time"
)

// A fresh device needs its first level so the user can choose a share.
// A trusted cache already has that information. In particular a reconnect
// is not a request to visit every directory or even re-list the root.
func (d *Device) connectIndex(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	v := d.indexView()
	if v.retired {
		return
	}
	if !v.snap.Last.IsZero() {
		d.probeRoot(v)
		return
	}
	d.Browse(ctx, "", "")
}

// Pin the connection and validate the root, without a directory listing.
// For an agent, successfully negotiating this exact session is the proof
// of availability. Local roots still require their device marker.
func (d *Device) probeRoot(v indexView) {
	if v.retired {
		return
	}
	r, err := d.root()
	if err != nil {
		return
	}
	defer r.Close()
	if r.client != nil && r.agentCl == nil {
		st, err := r.Lstat(".")
		if err != nil || !st.IsDir() {
			return
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.idx.epoch == v.epoch && !d.idx.retired && (r.agentCl == nil || d.idx.connected) && d.data == v.snap {
		d.online = true
	}
}

func (d *Device) readFolder(ctx context.Context, parent string, pol scopePolicy) (*snapshot, error) {
	r, err := d.root()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	entries, err := listOneLevel(ctx, r, pol, parent)
	if err != nil {
		return nil, err
	}
	if r.Root != nil {
		if err = d.checkLive(r); err != nil {
			return nil, err
		}
	}
	part := oneFolder(parent, entries)
	if parent == "" {
		d.updateSpace(r, part)
	} else {
		// Creating a child also changes its parent directory's attributes.
		// Refresh the parent entry without enumerating its siblings.
		st, err := r.Lstat(parent)
		if err != nil || !st.IsDir() || unsafeEntry(st) {
			return nil, ErrChanged
		}
		part.self = &Entry{Path: parent, Dir: true, Size: st.Size(), Modified: st.ModTime().UTC()}
	}
	return part, ctx.Err()
}

func oneFolder(parent string, entries []Entry) *snapshot {
	return &snapshot{Last: time.Now().UTC(), scanned: map[string]bool{parent: true}, Entries: entries}
}

// Searches read the last index, including offline records. Opening a folder
// updates just that folder, even when a full refresh is in progress.
func (d *Device) Browse(ctx context.Context, parent, q string) {
	if q != "" || !LibraryPath(parent) {
		return
	}
	v := d.indexView()
	if v.retired || !v.scope.allowsEntry(parent, true) {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	d.scanLock.Lock()
	defer d.scanLock.Unlock()
	if ctx.Err() != nil || !v.current() {
		return
	}
	part, err := d.readFolder(ctx, parent, v.scope)
	if err == nil {
		d.publishRemote(v.epoch, part, false, false)
	} else if parent == "" && ctx.Err() == nil {
		d.failedRoot(v.epoch, err)
	}
}

// Desktop browsing and ZIP traversal already have an authoritative listing.
// Reuse it rather than issue another ReadDir. Skip a stale observation when
// another listing of the same directory was published during the read.
func (d *Device) rememberListing(v indexView, parent string, entries []Entry) {
	if !v.scope.indexAllowedPath(parent, true) {
		return
	}
	d.scanLock.Lock()
	defer d.scanLock.Unlock()
	now := d.indexView()
	if now.retired || now.epoch != v.epoch || now.snap != v.snap && !sameFolder(now.snap, parent, v.snap.listed(parent)) {
		return
	}
	part := oneFolder(parent, append([]Entry(nil), entries...))
	if parent == "" {
		part.Spaces = now.snap.Spaces
	}
	d.publishRemote(v.epoch, part, false, false)
}

func (s *snapshot) listed(parent string) []Entry {
	ids := s.children[parent]
	out := make([]Entry, 0, len(ids))
	for _, i := range ids {
		out = append(out, s.Entries[i])
	}
	return out
}

// Ignore listing order. Reopening a folder with the same metadata must not
// rewrite the encrypted index. No recursive lookup or file I/O here.
func sameFolder(s *snapshot, parent string, entries []Entry) bool {
	if len(s.children[parent]) != len(entries) {
		return false
	}
	for _, e := range entries {
		i, ok := s.paths[e.Path]
		if !ok || s.Entries[i] != e {
			return false
		}
	}
	return true
}
