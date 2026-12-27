package deviceindex

import (
	"bytes"
	"os"
	"testing"
	"time"
)

func TestLibraryCacheIsolationAndLateRetirement(t *testing.T) {
	c := &Catalog{}
	must(t, c.initHub(t.TempDir()))
	saved := func(id string) *Device {
		d := newRemote(Spec{ID: id, Kind: "agent", Name: id})
		d.owner = c
		c.hub.items[id] = d
		d.data = &snapshot{Last: time.Now().UTC(), Entries: []Entry{{Path: "private-" + id + ".pdf", Size: 42}}}
		d.data.build()
		d.persistSnapshot()
		return d
	}
	restore := func(s Spec) *Device {
		d := newRemote(s)
		d.owner = c
		loadDeviceSnapshot(d, "")
		return d
	}
	a, b := saved("alpha"), saved("bravo")
	must(t, c.hub.save())
	p1, p2 := a.remoteCacheFile(), b.remoteCacheFile()
	if p1 == p2 {
		t.Fatal("devices share a cache file")
	}
	old := a.indexView()
	raw, err := os.ReadFile(p1)
	must(t, err)
	stat, err := os.Stat(p1)
	must(t, err)
	if len(raw) == 0 || bytes.Contains(raw, []byte("private-alpha.pdf")) || stat.Mode().Perm()&0077 != 0 {
		t.Fatal("unprotected cache")
	}
	other, err := os.ReadFile(p2)
	must(t, err)
	must(t, os.WriteFile(p1, other, 0600))
	if !restore(a.remote.spec).Info().Last.IsZero() {
		t.Fatal("accepted another device's cache")
	}
	must(t, os.WriteFile(p1, raw, 0600))
	changed := a.remote.spec
	changed.Plan = &DiskPlan{Revision: "new-scope"}
	if !restore(changed).Info().Last.IsZero() {
		t.Fatal("cache outlived a change in scope")
	}
	fresh := restore(a.remote.spec)
	if _, ok := fresh.data.paths["private-alpha.pdf"]; !ok || fresh.Info().Online {
		t.Fatal("missing offline metadata")
	}
	must(t, c.RemoveRemote(a.ID))
	must(t, a.commitCache(p1, raw, old))
	if _, err := os.Lstat(p1); !os.IsNotExist(err) {
		t.Fatal("late scan republished a removed device", err)
	}
	if _, ok := restore(b.remote.spec).data.paths["private-bravo.pdf"]; !ok {
		t.Fatal("unrelated device lost its snapshot")
	}
	before := b.indexView()
	must(t, b.resetIndex(false, scopePolicy{}))
	must(t, b.commitCache(p2, other, before))
	if !restore(b.remote.spec).Info().Last.IsZero() {
		t.Fatal("late scan bypassed session invalidation")
	}
}

func TestMergeRemotePreservesNewerBrowseAcrossBatches(t *testing.T) {
	d := newRemote(Spec{Kind: "agent", ID: "node"})
	d.idx.connected = true
	d.idx.touched = map[string]bool{}
	d.data = &snapshot{Entries: []Entry{{Path: "disk", Dir: true}, {Path: "disk/old", Dir: true}, {Path: "disk/old/sub", Dir: true}, {Path: "disk/old/sub/gone.pdf"}, {Path: "other", Dir: true}, {Path: "other/keep.txt"}}}
	d.data.build()
	publish := func(parent string, background, complete bool, entries ...Entry) {
		p := &snapshot{Last: time.Now().UTC(), Entries: entries, scanned: map[string]bool{parent: true}}
		d.scanLock.Lock()
		defer d.scanLock.Unlock()
		if !d.publishRemote(0, p, background, complete) {
			t.Fatal("publication failed", parent)
		}
	}
	publish("disk", false, false, Entry{Path: "disk/new.txt"})
	publish("disk", true, false, Entry{Path: "disk/old", Dir: true})
	publish("disk/old/sub", true, true, Entry{Path: "disk/old/sub/gone.pdf"})
	for _, key := range []string{"disk/old", "disk/old/sub", "disk/old/sub/gone.pdf"} {
		if _, ok := d.data.paths[key]; ok {
			t.Fatal("resurrected previously removed entry", key)
		}
	}
	for _, key := range []string{"disk/new.txt", "other/keep.txt"} {
		if _, ok := d.data.paths[key]; !ok {
			t.Fatal("newer or unrelated entry discarded", key)
		}
	}
}
