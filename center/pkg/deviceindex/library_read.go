package deviceindex

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"time"
)

// LibraryFolder enumerates just one live directory. A browser must present
// the first page's revision on every subsequent request. A change invalidates
// the entire walk, so a ZIP cannot silently skip or repeat files on a page edge.
func (d *Device) LibraryFolder(ctx context.Context, parent string, offset, limit int, revision string) ([]Entry, int, string, error) {
	if !LibraryPath(parent) || offset < 0 || limit < 1 || limit > 200 || offset > 0 && revision == "" || len(revision) > 64 {
		return nil, 0, "", ErrPath
	}
	if !d.Info().Online {
		return nil, 0, "", ErrChanged
	}
	if err := ctx.Err(); err != nil {
		return nil, 0, "", err
	}
	v := d.indexView()
	r, err := d.root()
	if err != nil {
		return nil, 0, "", err
	}
	defer r.Close()
	entries, err := listOneLevel(ctx, r, v.scope, parent)
	if err != nil {
		return nil, 0, "", err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	h := sha256.New()
	enc := json.NewEncoder(h)
	if err := enc.Encode([2]string{d.ID, parent}); err != nil {
		return nil, 0, "", err
	}
	for _, e := range entries {
		if err := enc.Encode(e); err != nil {
			return nil, 0, "", err
		}
	}
	version := hex.EncodeToString(h.Sum(nil))
	if revision != "" && revision != version || offset > len(entries) || !d.Info().Online {
		return nil, 0, "", ErrConflict
	}
	if !v.current() {
		return nil, 0, "", ErrChanged
	}
	if offset == 0 && revision == "" {
		d.rememberListing(v, parent, entries)
	}
	return entries[offset:min(offset+limit, len(entries))], len(entries), version, ctx.Err()
}

// Browse and directory downloads share the same visibility rules. Only
// inspect the requested folder and the components required to reach it.
func listOneLevel(ctx context.Context, r *storage, pol scopePolicy, parent string) ([]Entry, error) {
	if !pol.indexAllowedPath(parent, true) {
		return nil, ErrPath
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cur := parent
	if cur == "" {
		cur = "."
	}
	// A root can support SFTP READDIR without supporting LSTAT on ".".
	// Its identity was already checked during root acquisition.
	var dir *directory
	if parent != "" || r.Root != nil {
		var err error
		dir, err = folder(r, cur)
		if err != nil {
			return nil, err
		}
		defer dir.Close()
	}
	var entries []Entry
	seen := map[string]struct{}{}
	add := func(st os.FileInfo) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !safe(st.Name()) {
			return nil
		}
		p := path.Join(parent, st.Name())
		if !pol.indexAllowedPath(p, st.IsDir()) || !visibleEntry(p, st) || r.deny != nil && r.deny(p, st) {
			return nil
		}
		if _, ok := seen[p]; ok {
			return ErrConflict
		}
		seen[p] = struct{}{}
		entries = append(entries, Entry{Path: p, Dir: st.IsDir(), Size: st.Size(), Modified: st.ModTime().UTC()})
		return nil
	}
	if r.client != nil {
		files, err := r.client.ReadDirContext(ctx, r.at(cur))
		if err != nil {
			return nil, err
		}
		for _, st := range files {
			if err := add(st); err != nil {
				return nil, err
			}
		}
	} else {
		for {
			files, readErr := dir.ReadDir(256)
			if readErr != nil && readErr != io.EOF {
				return nil, readErr
			}
			for _, f := range files {
				if !safe(f.Name()) || f.Type()&os.ModeSymlink != 0 {
					continue
				}
				st, err := f.Info()
				if err != nil {
					return nil, err
				}
				if err = add(st); err != nil {
					return nil, err
				}
			}
			if readErr == io.EOF {
				break
			}
		}
	}
	return entries, ctx.Err()
}

func LibraryPath(p string) bool {
	if p == "" {
		return true
	}
	if len(p) > 4096 || !valid(p) {
		return false
	}
	for _, name := range strings.Split(p, "/") {
		if !explorerPart(name) {
			return false
		}
	}
	return true
}

func (d *Device) LibraryChunk(ctx context.Context, p string, size int64, modified time.Time, start int64, length int) ([]byte, error) {
	if !LibraryPath(p) || p == "" || start < 0 || size < 0 || start > size || length <= 0 || length > 1<<20 || modified.IsZero() {
		return nil, ErrPath
	}
	e, ok := d.Lookup(p)
	// A download can reach an unindexed folder. Refresh only its parent.
	if (!ok || e.Size != size || !e.Modified.Equal(modified)) && d.Info().Online {
		parent := path.Dir(p)
		if parent == "." {
			parent = ""
		}
		d.Browse(ctx, parent, "")
		e, ok = d.Lookup(p)
	}
	if !ok || e.Size != size || !e.Modified.Equal(modified) {
		return nil, ErrConflict
	}
	f, err := d.Open(e)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if start != 0 {
		n, err := f.Seek(start, io.SeekStart)
		if err != nil || n != start {
			return nil, ErrChanged
		}
	}
	buf := make([]byte, min(size-start, int64(length)))
	if _, err = io.ReadFull(cancellable{ctx, f}, buf); err != nil {
		return nil, err
	}
	if file, ok := f.(fileReader); ok {
		st, err := file.Stat()
		if err != nil || st.Size() != size || !st.ModTime().Equal(modified) {
			return nil, ErrConflict
		}
	}
	if now, ok := d.Lookup(p); !ok || now != e {
		return nil, ErrChanged
	}
	return buf, ctx.Err()
}
