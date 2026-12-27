package deviceindex

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"
)

// A place stores a non-secret binding of the device root and share layout.
// Reading places never touches a device: if the root or share layout is later
// rebound, the old binding no longer matches and the stale entry can be dropped
// instead of silently pointing at a same-named folder on a new disk.
func placeBinding(d *Device) string {
	if d == nil {
		return ""
	}
	v := d.indexView()
	if v.retired {
		return ""
	}
	h := sha256.New()
	h.Write([]byte("folio/place-binding/v1\x00"))
	h.Write([]byte(d.ID))
	h.Write([]byte{0})
	if d.remote != nil {
		s := d.remote.spec
		fmt.Fprintf(h, "%s\x00%s\x00%d\x00%s\x00", s.Kind, s.Host, s.Port, s.Root)
	} else {
		fmt.Fprintf(h, "local\x00%s\x00", d.Root)
	}
	fmt.Fprintf(h, "%t\x00%s\x00", v.scope.Scoped, v.scope.Binding)
	keys := make([]string, 0, len(v.scope.Roots))
	for root := range v.scope.Roots {
		keys = append(keys, root)
	}
	sort.Strings(keys)
	for _, root := range keys {
		h.Write([]byte(root))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

// PlaceBinding returns the non-IO binding token for an attached device.
func (c *Catalog) PlaceBinding(id string) string {
	if c == nil || id == "" {
		return ""
	}
	return placeBinding(c.Find(id))
}

// placePolicyWritable mirrors indexView.writable without requiring the cached
// online flag; callers either pass an online flag from memory or a live check.
func placePolicyWritable(v indexView, rel string) bool {
	if !v.device.Writable || !v.scope.writableTarget(rel, true) {
		return false
	}
	if rel == "" && v.device.remote != nil && v.device.remote.spec.Kind == "agent" {
		for _, i := range v.snap.children[""] {
			dir := v.snap.Entries[i]
			if dir.Dir && dir.Modified.Unix() == 1 {
				return false
			}
		}
	}
	for _, space := range v.snap.Spaces {
		if space.ReadOnly && (space.Path == "" || rel == space.Path || strings.HasPrefix(rel, space.Path+"/")) {
			return false
		}
	}
	return true
}

// PlaceState computes display flags purely from in-memory catalog state.
// It never opens a connection, lists a folder, or stats a path on disk.
// visible=false means the place must not be shown under the current scope,
// without implying the saved record should be deleted.
func (c *Catalog) PlaceState(id, rel string) (online, writable, visible bool) {
	if c == nil || id == "" || !LibraryPath(rel) {
		return false, false, false
	}
	d := c.Find(id)
	if d == nil {
		return false, false, false
	}
	v := d.indexView()
	if v.retired || !v.scope.allowsEntry(rel, true) {
		return false, false, false
	}
	online = v.online
	if rel != "" {
		if i, ok := v.snap.paths[rel]; ok && !v.snap.Entries[i].Dir {
			// The cached entry is now a regular file, not a directory.
			return online, false, false
		}
	}
	return online, online && placePolicyWritable(v, rel), true
}

// VerifyPlace validates a pin or inbox target against the live device root
// before saving. Only the requested path components are inspected; nothing is
// created, renamed or broadened. Returns the non-IO place binding to store.
func (c *Catalog) VerifyPlace(ctx context.Context, id, rel string, needWritable bool) (string, error) {
	if c == nil || id == "" || !LibraryPath(rel) {
		return "", ErrPath
	}
	d := c.Find(id)
	if d == nil {
		return "", ErrPath
	}
	v := d.indexView()
	if v.retired || !v.scope.allowsEntry(rel, true) {
		return "", ErrDenied
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	r, err := d.root()
	if err != nil {
		return "", ErrChanged
	}
	defer r.Close()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	cur := rel
	if cur == "" {
		cur = "."
	}
	st, err := inspect(r, cur)
	if err != nil {
		if err == ErrDenied {
			return "", ErrDenied
		}
		return "", ErrPath
	}
	if rel != "" && r.deny != nil && r.deny(rel, st) {
		return "", ErrDenied
	}
	if !st.IsDir() || st.Mode().Perm()&0111 == 0 {
		return "", ErrPath
	}
	if !v.current() {
		return "", ErrChanged
	}
	v = d.indexView()
	if !v.scope.allowsEntry(rel, true) {
		return "", ErrDenied
	}
	if needWritable && (!placePolicyWritable(v, rel) || st.Mode().Perm()&0222 == 0) {
		return "", ErrDenied
	}
	return placeBinding(d), nil
}
