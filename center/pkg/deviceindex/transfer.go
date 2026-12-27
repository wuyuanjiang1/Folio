package deviceindex

import (
	"context"
	"crypto/sha256"
	"io"
	"maps"
	"os"
	"path"
	"sort"
)

// Manifest entries are per relative path. Never silently omit uncopyable
// items (e.g. links or hidden files) when moving an entire directory.
type fingerprint struct {
	Dir  bool
	Size int64
	Hash [sha256.Size]byte
}
type manifest map[string]fingerprint

func tree(ctx context.Context, src *storage, from string, dst *storage, to string) (manifest, error) {
	return verifiedTree(ctx, src, from, dst, to, nil)
}
func verifiedTree(ctx context.Context, src *storage, from string, dst *storage, to string, peer *lanPeer) (manifest, error) {
	result := manifest{}
	var visit func(string) error
	visit = func(rel string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		a, b := path.Join(from, rel), path.Join(to, rel)
		if !permittedInternal(a) || dst != nil && !permittedInternal(b) {
			return ErrDenied
		}
		st, err := inspect(src, a)
		if err != nil {
			return err
		}
		if st.IsDir() {
			f, err := folder(src, a)
			if err != nil {
				return err
			}
			entries, err := f.ReadDir(-1)
			f.Close()
			if err != nil {
				return err
			}
			if dst != nil {
				if err = dst.Mkdir(b, 0700); err != nil {
					return err
				}
			}
			result[rel] = fingerprint{Dir: true}
			sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
			for _, e := range entries {
				if !safe(e.Name()) || e.Type()&os.ModeSymlink != 0 {
					return ErrPath
				}
				if err = visit(path.Join(rel, e.Name())); err != nil {
					return err
				}
			}
			return nil
		}
		if peer != nil && dst == nil && st.Mode().IsRegular() {
			if sum, ok := localProof(ctx, peer, a, st.Size()); ok {
				after, err := inspect(src, a)
				if err != nil || after.Size() != st.Size() || !after.ModTime().Equal(st.ModTime()) {
					return ErrConflict
				}
				result[rel] = fingerprint{Size: st.Size(), Hash: sum}
				return nil
			}
		}
		f, err := src.Open(a)
		if err != nil {
			return err
		}
		defer f.Close()
		actual, err := f.Stat()
		if err != nil || (src.client == nil && !os.SameFile(st, actual)) || !actual.Mode().IsRegular() {
			return ErrConflict
		}
		h := sha256.New()
		reader := cancellable{ctx, f}
		if dst != nil {
			if err = writeNew(dst, b, io.TeeReader(reader, h), st.Size(), 0600); err != nil {
				return err
			}
		} else {
			n, err := io.Copy(h, reader)
			if err != nil {
				return err
			}
			if n != st.Size() {
				return ErrConflict
			}
		}
		after, err := f.Stat()
		if err != nil || after.Size() != st.Size() || !after.ModTime().Equal(st.ModTime()) {
			return ErrConflict
		}
		var sum [sha256.Size]byte
		copy(sum[:], h.Sum(nil))
		result[rel] = fingerprint{Size: st.Size(), Hash: sum}
		return nil
	}
	return result, visit("")
}
func transfer(ctx context.Context, d *Device, r *storage, dest *Device, dr *storage, a Action, to string) error {
	parent, err := folder(dr, path.Dir(to))
	if err != nil {
		return err
	}
	defer parent.Close()
	if err = absent(dr, to); err != nil {
		return err
	}
	if a.Dir {
		// Reject nested destinations reached through aliases of the same directory.
		orig, err := inspect(r, a.Path)
		if err != nil {
			return err
		}
		for p := path.Dir(to); ; p = path.Dir(p) {
			st, err := dr.Stat(p)
			if err != nil {
				return err
			}
			if r.client == nil && dr.client == nil && os.SameFile(orig, st) {
				return ErrPath
			}
			if p == "." {
				break
			}
		}
	}
	// Own a private random directory; never clean up a user-supplied path.
	stage := temp(to)
	if err = dr.Mkdir(stage, 0700); err != nil {
		return err
	}
	defer dr.RemoveAll(stage)
	tmp := path.Join(stage, "payload")
	sent, err := tree(ctx, r, a.Path, dr, tmp)
	if err != nil {
		return err
	}
	copied, err := tree(ctx, dr, tmp, nil, "")
	if err != nil {
		return err
	}
	if !maps.Equal(sent, copied) {
		return ErrConflict
	}
	if _, err = d.current(r, a); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if d.checkLive(r) != nil || dest.checkLive(dr) != nil {
		return ErrChanged
	}
	if err = publish(dr, tmp, to); err != nil {
		return err
	}
	if a.Op != "move" {
		return nil
	}
	// A disconnect or concurrent edit after commit leaves the original in place.
	got, err := tree(ctx, dr, to, nil, "")
	if err != nil || !maps.Equal(sent, got) {
		return ErrPartial
	}
	latest, err := tree(ctx, r, a.Path, nil, "")
	if err != nil || !maps.Equal(sent, latest) {
		return ErrPartial
	}
	if ctx.Err() != nil || dest.checkLive(dr) != nil || d.checkLive(r) != nil {
		return ErrPartial
	}
	if _, err = d.current(r, a); err != nil {
		return ErrPartial
	}
	if _, err = recycle(r, a.Path, "move"); err != nil {
		return ErrPartial
	}
	return nil
}
