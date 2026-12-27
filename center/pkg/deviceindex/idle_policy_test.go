package deviceindex

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestIdlePolicyRemoteOnlyListsOnBrowseOrManualRefresh reuses the loopback
// SFTP harness from library_load_test.go and its real LIST counters.
func TestIdlePolicyRemoteOnlyListsOnBrowseOrManualRefresh(t *testing.T) {
	base := loadTestBaseDir(t)
	root := filepath.Join(base, "share")
	must(t, os.MkdirAll(filepath.Join(root, "alpha", "nested"), 0700))
	must(t, os.MkdirAll(filepath.Join(root, "beta"), 0700))
	for rel, name := range map[string]string{
		"alpha/alpha_unique.txt":       "alpha_unique.txt",
		"alpha/nested/deep_unique.txt": "deep_unique.txt",
		"beta/sibling_unique.txt":      "sibling_unique.txt",
	} {
		must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(rel)), []byte(name), 0600))
	}

	cred := loadNewSFTPCred(t)
	srv, err := loadStartSFTPServer(t, root, 0, cred)
	must(t, err)
	t.Cleanup(srv.stop)

	c := loadTestCatalog(t, base)
	spec := Spec{
		Name: "空闲策略SFTP", Host: "127.0.0.1", Port: srv.port,
		User: "loadtest", Password: cred.pass, Root: root, Pin: cred.pin, Writable: true,
	}
	srv.lists.Store(0)
	srv.rootLists.Store(0)
	id, err := c.SaveSFTP(spec)
	must(t, err)
	t.Cleanup(func() { _ = c.RemoveRemote(id) })
	d := c.Find(id)
	loadWait(t, "SFTP device online", 15*time.Second, func() bool {
		return d != nil && d.Info().Online
	})

	// 1. Startup + idle: only root LISTs are allowed (0-2 beyond the initial
	// one), no subdirectory LISTs, and child files are not indexed yet.
	totalStart, rootStart := srv.lists.Load(), srv.rootLists.Load()
	time.Sleep(2 * time.Second)
	totalAfter, rootAfter := srv.lists.Load(), srv.rootLists.Load()
	if rootStart < 1 || rootStart > 2 || rootAfter < 1 || rootAfter > 2 || totalAfter-totalStart != 0 || totalStart-rootStart != 0 {
		t.Fatalf("startup/idle LISTs not root-only: start total=%d root=%d, after 2s total=%d root=%d (want root 1..2, 0 subdir LISTs)", totalStart, rootStart, totalAfter, rootAfter)
	}
	for _, q := range []string{"alpha_unique.txt", "deep_unique.txt", "sibling_unique.txt"} {
		res, err := c.SearchIndex(IndexQuery{Device: id, Q: q})
		must(t, err)
		if res.Total != 0 {
			t.Fatalf("child file %q already indexed before Browse or manual refresh", q)
		}
	}

	// 2. User Browse lists only the target directory's single level:
	// its direct file becomes searchable, sibling and deeper files do not.
	srv.lists.Store(0)
	srv.rootLists.Store(0)
	d.Browse(context.Background(), "alpha", "")
	if n := srv.lists.Load(); n < 1 || n > 2 || srv.rootLists.Load() != 0 {
		t.Fatalf("Browse LIST count wrong: total=%d root=%d (want 1-2 target-only LISTs, 0 root)", n, srv.rootLists.Load())
	}
	res, err := c.SearchIndex(IndexQuery{Device: id, Q: "alpha_unique.txt"})
	must(t, err)
	if res.Total != 1 {
		t.Fatalf("Browse did not index target directory's file: total=%d", res.Total)
	}
	for _, q := range []string{"deep_unique.txt", "sibling_unique.txt"} {
		res, err := c.SearchIndex(IndexQuery{Device: id, Q: q})
		must(t, err)
		if res.Total != 0 {
			t.Fatalf("Browse listed beyond target level: %q became searchable", q)
		}
	}

	// 3. Non-empty SearchIndex reads memory only and issues zero LISTs.
	srv.lists.Store(0)
	srv.rootLists.Store(0)
	res, err = c.SearchIndex(IndexQuery{Device: id, Q: "alpha_unique.txt"})
	must(t, err)
	if res.Total != 1 {
		t.Fatalf("expected non-empty SearchIndex result, got %d", res.Total)
	}
	if srv.lists.Load() != 0 || srv.rootLists.Load() != 0 {
		t.Fatalf("non-empty SearchIndex triggered LISTs: total=%d root=%d", srv.lists.Load(), srv.rootLists.Load())
	}

	// 4. Explicit RequestIndex traverses subdirectories and finds deep/sibling files.
	srv.lists.Store(0)
	srv.rootLists.Store(0)
	must(t, c.RequestIndex(id))
	loadWait(t, "manual RequestIndex indexes deep and sibling files", 20*time.Second, func() bool {
		for _, q := range []string{"alpha_unique.txt", "deep_unique.txt", "sibling_unique.txt"} {
			r, e := c.SearchIndex(IndexQuery{Device: id, Q: q})
			if e != nil || r.Total != 1 {
				return false
			}
		}
		return !d.Info().Scanning
	})
	if srv.rootLists.Load() < 1 || srv.lists.Load()-srv.rootLists.Load() < 1 {
		t.Fatalf("RequestIndex did not traverse subdirectories: total LIST=%d root LIST=%d", srv.lists.Load(), srv.rootLists.Load())
	}
}

// TestIdlePolicyLocalIntervalAndWatchDoNotFullScan verifies that legacy
// IntervalSeconds:5 and Source.WatchChanges:true do not cause periodic full
// scans or discovery of new descendant files during a 6s window, while a
// manual refresh still updates the index.
func TestIdlePolicyLocalIntervalAndWatchDoNotFullScan(t *testing.T) {
	base := loadTestBaseDir(t)
	root := filepath.Join(base, "locals")
	const id = "localidle"
	must(t, os.MkdirAll(filepath.Join(root, "docs", "sub"), 0700))
	must(t, os.WriteFile(filepath.Join(root, Marker), []byte(id+"\n"), 0600))
	must(t, os.WriteFile(filepath.Join(root, "docs", "sub", "seed_note.txt"), []byte("seed"), 0600))

	c, err := New(Config{
		Cache:           filepath.Join(base, "cache"),
		IntervalSeconds: 5,
		Devices: []Source{{
			ID: id, Name: "本地空闲盘", Root: root,
			WatchChanges: true, Writable: true,
		}},
	})
	must(t, err)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c.Start(ctx)
	c.StartIndex(ctx)
	d := c.Find(id)
	loadWait(t, "local device online after startup", 10*time.Second, func() bool {
		return d != nil && d.Info().Online && !d.Info().Scanning
	})

	// Create brand-new descendants only after startup work has settled.
	must(t, os.WriteFile(filepath.Join(root, "docs", "sub", "idle_new_deep.txt"), []byte("new"), 0600))
	must(t, os.MkdirAll(filepath.Join(root, "brandnew"), 0700))
	must(t, os.WriteFile(filepath.Join(root, "brandnew", "idle_new_sub.txt"), []byte("new"), 0600))

	// Six seconds exceeds IntervalSeconds:5 (and any short watch debounce).
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		res, err := c.SearchIndex(IndexQuery{Device: id, Q: "idle_new_", Limit: 60})
		must(t, err)
		if res.Total != 0 {
			t.Fatalf("periodic background scan discovered new files without manual refresh: %+v", res.Items)
		}
		time.Sleep(200 * time.Millisecond)
	}

	// Manual refresh must traverse and discover the new descendants.
	must(t, c.RequestIndex(id))
	loadWait(t, "manual refresh indexes new local files", 15*time.Second, func() bool {
		res, e := c.SearchIndex(IndexQuery{Device: id, Q: "idle_new_", Limit: 60})
		return e == nil && res.Total == 2 && !d.Info().Scanning
	})
}
