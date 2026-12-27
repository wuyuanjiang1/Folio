package deviceindex

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

func TestSearchIndexLocalTypesPaginationAndOffline(t *testing.T) {
	root := t.TempDir()
	must(t, os.WriteFile(filepath.Join(root, Marker), []byte("idx01"), 0600))
	must(t, os.MkdirAll(filepath.Join(root, "docs", "sub"), 0700))
	must(t, os.MkdirAll(filepath.Join(root, ".hiddenDir"), 0700))
	for _, f := range []string{
		"docs/a.pdf", "docs/b.docx", "docs/c.txt", "docs/d.jpg", "docs/e.mp4", "docs/f.mp3", "docs/g.zip", "docs/h.bin",
		"docs/sub/deep-note.md", ".hiddenDir/secret.md",
	} {
		must(t, os.WriteFile(filepath.Join(root, f), []byte("abc"), 0600))
	}
	must(t, os.Symlink(filepath.Join(root, "docs/a.pdf"), filepath.Join(root, "link.pdf")))
	must(t, os.MkdirAll(filepath.Join(root, trash), 0700))
	must(t, os.WriteFile(filepath.Join(root, trash, "trash-item.pdf"), []byte("x"), 0600))

	cfg := Config{Cache: t.TempDir(), IntervalSeconds: 60, Devices: []Source{{ID: "idx01", Name: "本机盘", Root: root, Writable: true}}}
	cat, err := New(cfg)
	must(t, err)
	d := cat.Find("idx01")
	must(t, d.Refresh(context.Background()))

	// Search by type across all directories.
	img, err := cat.SearchIndex(IndexQuery{Q: "d", Type: "image"})
	must(t, err)
	if img.Total != 1 || img.Items[0].Entry.Path != "docs/d.jpg" || !img.Items[0].Online || !img.Items[0].Writable {
		t.Fatal("image search", img)
	}
	for _, tc := range []struct {
		typ, name string
		count     int
	}{
		{"document", "note", 1},
		{"video", "mp4", 1},
		{"audio", "mp3", 1},
		{"archive", "zip", 1},
		{"other", "bin", 1},
		{"folder", "sub", 1},
	} {
		r, err := cat.SearchIndex(IndexQuery{Q: tc.name, Type: tc.typ})
		must(t, err)
		if r.Total != tc.count {
			t.Fatalf("type %s query %s got %d want %d: %+v", tc.typ, tc.name, r.Total, tc.count, r.Items)
		}
	}
	// Hidden, symlink, trash excluded from all searches.
	for _, q := range []string{"secret", "link.pdf", "trash-item"} {
		r, err := cat.SearchIndex(IndexQuery{Q: q})
		must(t, err)
		if r.Total != 0 {
			t.Fatalf("excluded item %s matched", q)
		}
	}

	// List direct children only.
	lr, err := cat.SearchIndex(IndexQuery{Device: "idx01", Path: "docs", List: true})
	must(t, err)
	if lr.Total != 9 { // 8 files + 1 dir
		t.Fatalf("direct children count %d: %+v", lr.Total, lr.Items)
	}
	folders, err := cat.SearchIndex(IndexQuery{Device: "idx01", Path: "docs", List: true, Folders: true})
	must(t, err)
	if folders.Total != 1 || folders.Items[0].Entry.Path != "docs/sub" {
		t.Fatal("folders filter", folders)
	}

	// Stable pagination with no overlap.
	var page1 []string
	for offset := 0; offset < 4; offset += 2 {
		r, err := cat.SearchIndex(IndexQuery{Q: ".", Offset: offset, Limit: 2})
		must(t, err)
		for _, it := range r.Items {
			page1 = append(page1, it.Entry.Path)
		}
	}
	seen := map[string]bool{}
	for _, p := range page1 {
		if seen[p] {
			t.Fatal("duplicate page item", p)
		}
		seen[p] = true
	}

	// IndexEntry for device root and files, including unsafe path rejection.
	head, ok := cat.IndexEntry("idx01", "")
	if !ok || head.Entry.Path != "" || !head.Entry.Dir || !head.Online {
		t.Fatal("device root", head, ok)
	}
	if _, ok := cat.IndexEntry("idx01", "../outside"); ok {
		t.Fatal("traversal accepted")
	}
	if _, ok := cat.IndexEntry("missing", ""); ok {
		t.Fatal("unknown device accepted")
	}

	// Offline: still listable and IndexEntry works, Writable=false.
	must(t, os.Remove(filepath.Join(root, Marker)))
	mustErr := d.Refresh(context.Background())
	if mustErr == nil {
		t.Fatal("expected offline error")
	}
	off, err := cat.SearchIndex(IndexQuery{Q: "pdf"})
	must(t, err)
	if off.Total != 1 || off.Items[0].Online || off.Items[0].Writable || off.Items[0].Last.IsZero() {
		t.Fatal("offline search result", off.Items)
	}
	hit, ok := cat.IndexEntry("idx01", "docs/a.pdf")
	if !ok || hit.Online || hit.Writable {
		t.Fatal("offline IndexEntry", hit, ok)
	}
	// RequestIndex on offline device must keep snapshot.
	must(t, cat.RequestIndex("idx01"))
	time.Sleep(80 * time.Millisecond)
	still, err := cat.SearchIndex(IndexQuery{Q: "pdf"})
	must(t, err)
	if still.Total != 1 {
		t.Fatal("offline refresh lost snapshot", still)
	}
}

func TestRemoteSnapshotPersistRestartAndManualIndex(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c, _, _ := writablePair(t)
	vault := t.TempDir()
	must(t, c.initHub(vault))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	code, id, e := c.Invite("远端节点", c.hub.listener.Addr().String())
	must(t, e)

	folder := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(folder, "movies", "2026"), 0700))
	must(t, os.WriteFile(filepath.Join(folder, "movies", "2026", "clip.mp4"), []byte("video"), 0600))
	must(t, os.MkdirAll(filepath.Join(folder, ".cache"), 0700))
	must(t, os.WriteFile(filepath.Join(folder, ".cache", "hidden.txt"), []byte("x"), 0600))
	must(t, os.WriteFile(filepath.Join(folder, "note.txt"), []byte("hello"), 0600))

	l := &Link{Folder: folder, Writable: true}
	done := make(chan error, 1)
	cfg := filepath.Join(t.TempDir(), "cfg.json")
	go func() { done <- l.Run(cfg, code, func() {}) }()

	waitLink(t, func() bool { return c.Find(id) != nil && c.Find(id).Info().Online })
	d := c.Find(id)
	must(t, c.RequestIndex(id))
	waitLink(t, func() bool {
		hit, ok := c.IndexEntry(id, "movies/2026/clip.mp4")
		return ok && hit.Online && !d.Info().Scanning
	})
	hit, ok := c.IndexEntry(id, "movies/2026/clip.mp4")
	if !ok || hit.Entry.Size != 5 || hit.Online != true {
		t.Fatal("indexed nested remote file", hit, ok)
	}
	// Device root hit has Modified/Last non-zero after scan.
	rootHit, ok := c.IndexEntry(id, "")
	if !ok || rootHit.Entry.Path != "" || !rootHit.Entry.Dir {
		t.Fatal("remote root entry", rootHit, ok)
	}
	// Hidden .cache not indexed.
	if _, ok := c.IndexEntry(id, ".cache/hidden.txt"); ok {
		t.Fatal("hidden remote dir indexed")
	}

	// Disconnect agent -> offline snapshot still lists and survives restart.
	d.remote.mu.Lock()
	if d.remote.agent != nil {
		d.remote.agent.Close()
	}
	d.remote.mu.Unlock()
	<-done
	waitLink(t, func() bool { return !d.Info().Online })
	offHit, ok := c.IndexEntry(id, "movies/2026/clip.mp4")
	if !ok || offHit.Online || offHit.Writable || offHit.Last.IsZero() {
		t.Fatal("offline remote snapshot", offHit, ok)
	}
	lr, err := c.SearchIndex(IndexQuery{Device: id, Path: "movies/2026", List: true})
	must(t, err)
	if lr.Total != 1 || lr.Items[0].Online {
		t.Fatal("offline list", lr)
	}

	// Simulate process restart: a fresh Device instance with the same scope
	// loads the persisted remote snapshot without a live agent connection.
	spec := d.remote.spec
	fresh := newRemote(spec)
	fresh.owner = c
	loadDeviceSnapshot(fresh, "")
	fresh.mu.RLock()
	_, found := fresh.data.paths["movies/2026/clip.mp4"]
	fresh.mu.RUnlock()
	if !found || fresh.online {
		t.Fatal("fresh restart snapshot load failed")
	}

	// RemoveRemote deletes snapshot files and clears IndexEntry.
	must(t, c.RemoveRemote(id))
	if _, ok := c.IndexEntry(id, "movies/2026/clip.mp4"); ok {
		t.Fatal("removed device still in IndexEntry")
	}
	if _, err := os.Stat(d.remoteCacheFile()); !os.IsNotExist(err) {
		t.Fatal("snapshot cache not cleaned after remove", err)
	}
}

func TestIndexScopedLimitsAndRevocation(t *testing.T) {
	base := t.TempDir()
	mkDir := func(name string) string {
		p := filepath.Join(base, name)
		must(t, os.MkdirAll(p, 0700))
		must(t, os.WriteFile(filepath.Join(p, "keep.txt"), []byte("keep-"+name), 0600))
		return p
	}
	rwDir, roDir := mkDir("rw"), mkDir("ro")
	statsFn := func() (*sftp.StatVFS, error) { return diskStats(base) }
	roots := []ManagedRoot{{
		Disk: ManagedDisk{
			LocalPool: LocalPool{ID: "disk-one", Name: "数据卷", Path: "/", Total: 4096 * 1000, Free: 4096 * 500, Available: true, CanWrite: true},
			Roots:     []string{"/rw", "/ro"}, Limits: "ww",
		},
		Paths: map[string]string{"/rw": rwDir, "/ro": roDir}, Stats: statsFn,
	}}
	f := newROManagedFixture(t, roots, nil, base)
	rw := []LocalChoice{{ID: "disk-one", Writable: true}}
	// Center RW, local limits "wr": /rw writable, /ro read-only.
	d := f.apply(t, []string{"wr"}, rw)

	// Search all indexed files.
	// Request manual index after session/limits settle.
	must(t, f.c.RequestIndex(f.id))
	waitLink(t, func() bool {
		r, err := f.c.SearchIndex(IndexQuery{Q: "keep.txt"})
		return err == nil && r.Total == 2
	})
	hitRO, ok := f.c.IndexEntry(f.id, "数据卷/ro/keep.txt")
	if !ok {
		t.Fatal("missing ro file")
	}
	if hitRO.Writable || !hitRO.Online {
		t.Fatalf("expected ro root file online but non-writable, got %+v", hitRO)
	}
	hitRW, ok := f.c.IndexEntry(f.id, "数据卷/rw/keep.txt")
	if !ok || !hitRW.Writable {
		t.Fatalf("expected rw root file writable: %+v %v", hitRW, ok)
	}
	// Device root of scoped device is virtual and not directly writable as target.
	rootHit, ok := f.c.IndexEntry(f.id, "")
	if !ok || rootHit.Writable {
		t.Fatalf("scoped virtual root must not be writable target: %+v", rootHit)
	}
	// Virtual parent listing from "" lists 数据卷; listing 数据卷 lists virtual roots rw and ro.
	lr, err := f.c.SearchIndex(IndexQuery{Device: f.id, Path: "数据卷", List: true})
	must(t, err)
	if lr.Total != 2 {
		t.Fatalf("scoped root direct children %d: %+v", lr.Total, lr)
	}
	// Virtual parent is allowed for IndexEntry and non-writable.
	vh, ok := f.c.IndexEntry(f.id, "数据卷")
	if !ok || !vh.Entry.Dir || vh.Writable {
		t.Fatal("virtual parent IndexEntry", vh, ok)
	}

	// Tighten local limits to "-" for /ro (root disabled): ro metadata must be cleaned, never leaked.
	d = f.apply(t, []string{"w-"}, nil)
	if _, ok := f.c.IndexEntry(f.id, "数据卷/ro/keep.txt"); ok {
		t.Fatal("disabled root still in IndexEntry after Limits change")
	}
	sr, err := f.c.SearchIndex(IndexQuery{Q: "keep.txt"})
	must(t, err)
	if sr.Total != 1 || sr.Items[0].Entry.Path != "数据卷/rw/keep.txt" {
		t.Fatal("search leaked disabled root", sr)
	}
	// rw remains writable after scope narrow.
	rwAfter, ok := f.c.IndexEntry(f.id, "数据卷/rw/keep.txt")
	if !ok || !rwAfter.Writable {
		t.Fatal("remaining rw root lost writable flag", rwAfter, ok)
	}
	waitLink(t, func() bool { return !d.Info().Scanning })
	d.persistSnapshot()
	restarted := newRemote(d.remote.spec)
	restarted.owner = f.c
	loadDeviceSnapshot(restarted, "")
	if !restarted.idx.scope.Scoped || restarted.Info().Online || restarted.data.Last.IsZero() {
		t.Fatal("missing offline scope after restart")
	}
	if _, ok := restarted.data.paths["数据卷/ro/keep.txt"]; ok {
		t.Fatal("disabled root survived a restart")
	}
	if _, ok := restarted.data.paths["数据卷/rw/keep.txt"]; !ok {
		t.Fatal("remaining root missing after restart")
	}
}
