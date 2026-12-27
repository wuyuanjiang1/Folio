package deviceindex

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"maps"
	"os"
	"path/filepath"
)

// Every remote has its own sealed metadata file. No file contents, secrets,
// sessions or absolute source roots are written to the library cache.
type remoteSnapshot struct {
	Scope scopePolicy
	Data  *snapshot
}

const maxRemoteCache = 96 << 20

func (d *Device) cacheIdentity() []byte {
	s := d.remote.spec
	rev := ""
	if s.Plan != nil {
		rev = s.Plan.Revision
	}
	data, _ := json.Marshal([]any{"folio-index/v1", s.ID, s.Kind, s.Host, s.Port, s.User, s.Pin, s.Root, s.Writable, rev})
	sum := sha256.Sum256(data)
	return sum[:]
}
func (d *Device) remoteCacheFile() string {
	if d.remote == nil || d.owner == nil || d.owner.hub == nil || d.owner.hub.box == nil || d.owner.hub.dir == "" {
		return ""
	}
	return filepath.Join(d.owner.hub.dir, fmt.Sprintf(".folio-index-%x.enc", sha256.Sum256([]byte(d.ID))))
}
func loadDeviceSnapshot(d *Device, cacheFile string) {
	if d.remote == nil {
		if f, err := os.Open(cacheFile); err == nil {
			defer f.Close()
			var s snapshot
			if json.NewDecoder(f).Decode(&s) == nil {
				d.data = &s
			}
		}
		d.data.build()
		return
	}
	file := d.remoteCacheFile()
	if file == "" {
		return
	}
	st, err := os.Lstat(file)
	if err != nil || !st.Mode().IsRegular() || st.Size() > maxRemoteCache {
		return
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return
	}
	decoded, err := d.owner.hub.box.Open(data[:0], nil, data, d.cacheIdentity())
	if err != nil {
		return
	}
	z, err := gzip.NewReader(bytes.NewReader(decoded))
	if err != nil {
		return
	}
	defer z.Close()
	var cache remoteSnapshot
	dec := json.NewDecoder(io.LimitReader(z, maxRemoteCache))
	if dec.Decode(&cache) != nil || dec.Decode(new(any)) != io.EOF || cache.Data == nil ||
		cache.Data.Last.IsZero() || d.remote.spec.Plan != nil && !cache.Scope.Scoped {
		return
	}
	cache.Data.build()
	d.idx.scope = cache.Scope
	d.data = cache.Data
}

// Serialize off-lock. Retirement takes the same short publication lock as
// the final rename. A late scan can never recreate a retired snapshot.
func (d *Device) persistSnapshot() {
	file := d.remoteCacheFile()
	v := d.indexView()
	if file == "" || v.retired || v.snap.Last.IsZero() {
		return
	}
	var buf bytes.Buffer
	z, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	err := json.NewEncoder(z).Encode(remoteSnapshot{Scope: v.scope, Data: v.snap})
	if closeErr := z.Close(); err == nil {
		err = closeErr
	}
	if err == nil && buf.Len() < maxRemoteCache {
		payload := d.owner.hub.box.Seal(nil, nil, buf.Bytes(), d.cacheIdentity())
		err = d.commitCache(file, payload, v)
	}
	if err != nil {
		log.Printf("[library] %s: unable to persist snapshot: %v", d.ID, err)
	}
}
func (d *Device) commitCache(file string, payload []byte, v indexView) error {
	d.cacheLock.Lock()
	defer d.cacheLock.Unlock()
	if !v.current() {
		return nil
	}
	f, err := os.CreateTemp(filepath.Dir(file), ".folio-index-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(payload); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.idx.retired || d.idx.epoch != v.epoch || d.data != v.snap {
		return nil
	}
	return os.Rename(f.Name(), file)
}

// A managed plan already binds the disk IDs, definitions and revision.
// Its effective roots include local limits. An ordinary agent must instead
// supply a stable share tag: equal display names alone prove nothing.
func (p scopePolicy) reusable(next scopePolicy) bool {
	if p.Scoped || next.Scoped {
		return p.Scoped && next.Scoped && maps.Equal(p.Roots, next.Roots) && maps.Equal(p.Ancestors, next.Ancestors)
	}
	return p.Binding != "" && p.Binding == next.Binding
}

// A new agent session may expose a different set of shares, even when the
// device ID and the top-level folder names are unchanged. The caller holds
// remote.mu. Nothing here waits on a live storage client or the hub lock.
func (d *Device) resetIndex(retire bool, scope scopePolicy) error {
	d.cacheLock.Lock()
	defer d.cacheLock.Unlock()
	d.mu.Lock()
	defer d.mu.Unlock()
	d.idx.epoch++
	if d.idx.cancel != nil {
		d.idx.cancel()
	}
	reuse := !retire && !d.idx.retired && d.idx.scope.reusable(scope)
	d.idx.cancel = nil
	d.idx.touched = nil
	d.idx.pending = false
	d.idx.retired = retire
	previous := d.idx.scope
	d.idx.scope = scope
	d.idx.connected = false
	d.online = false
	if reuse {
		return nil
	}
	next := &snapshot{}
	if !retire && previous.Scoped && scope.Scoped {
		// The same managed plan still pins each real disk and path. A
		// stricter local ceiling invalidates removed roots immediately,
		// but need not discard names under unrelated surviving roots.
		for _, e := range d.data.Entries {
			if previous.indexAllowedPath(e.Path, e.Dir) && scope.indexAllowedPath(e.Path, e.Dir) {
				next.Entries = append(next.Entries, e)
			}
		}
		next.Partial = true
		next.rebuild(true)
		// Zero Last forces a fresh one-level view (including read-only
		// flags) before reconnect. The superseded disk cache is removed.
	}
	d.data = next
	if file := d.remoteCacheFile(); file != "" {
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}
