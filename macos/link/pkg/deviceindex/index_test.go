package deviceindex

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func must(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}
func fixture(t *testing.T) (Config, *Device) {
	t.Helper()
	root := t.TempDir()
	c := Config{Cache: t.TempDir(), IntervalSeconds: 10, Devices: []Source{{ID: "linux01", Name: "资料盘", Root: root}}}
	must(t, os.WriteFile(filepath.Join(root, Marker), []byte("linux01\n"), 0600))
	cat, err := New(c)
	must(t, err)
	return c, cat.Find("linux01")
}
func TestIncrementalView(t *testing.T) {
	_, d := fixture(t)
	ctx := context.Background()
	dir := filepath.Join(d.Root, "照片")
	must(t, os.Mkdir(dir, 0700))
	a := filepath.Join(dir, "A.txt")
	must(t, os.WriteFile(a, []byte("old"), 0600))
	must(t, d.Refresh(ctx))
	old, ok := d.Lookup("照片/A.txt")
	if !ok || old.Size != 3 {
		t.Fatal(old)
	}
	f, err := d.Open(old)
	must(t, err)
	f.Close()
	must(t, os.WriteFile(a, []byte("longer"), 0600))
	if _, err = d.Open(old); err == nil {
		t.Fatal("stale download allowed")
	}
	must(t, d.Refresh(ctx))
	if d.Info().Bytes != 6 {
		t.Fatal("size not updated")
	}
	changed, _ := d.Lookup(old.Path)
	mt := time.Now().Add(time.Hour)
	must(t, os.Chtimes(a, mt, mt))
	must(t, d.Refresh(ctx))
	if _, err = d.Open(changed); err == nil {
		t.Fatal("stale same-size entry accepted")
	}
	must(t, os.Rename(a, filepath.Join(dir, "B.txt")))
	must(t, d.Refresh(ctx))
	if _, ok = d.Lookup(old.Path); ok {
		t.Fatal("stale path")
	}
	if _, ok = d.Lookup("照片/B.txt"); !ok {
		t.Fatal("missing renamed file")
	}
	must(t, os.Remove(filepath.Join(dir, "B.txt")))
	must(t, d.Refresh(ctx))
	if d.Info().Files != 0 || !d.Info().Online {
		t.Fatal(d.Info())
	}
}
func TestOfflineAndRestart(t *testing.T) {
	c, d := fixture(t)
	ctx := context.Background()
	p := filepath.Join(d.Root, "keep.txt")
	must(t, os.WriteFile(p, []byte("untouched"), 0600))
	must(t, d.Refresh(ctx))
	mark := filepath.Join(d.Root, Marker)
	must(t, os.Remove(mark))
	if d.Refresh(ctx) == nil || d.Info().Online || d.Info().Files != 1 {
		t.Fatal("missing marker lost snapshot")
	}
	cat, e := New(c)
	must(t, e)
	d = cat.Devices[0]
	if d.Info().Online || d.Info().Files != 1 {
		t.Fatal("offline cache")
	}
	if _, ok := d.Lookup("keep.txt"); ok {
		t.Fatal("offline download")
	}
	must(t, os.WriteFile(mark, []byte("another-id"), 0600))
	if d.Refresh(ctx) == nil {
		t.Fatal("wrong disk accepted")
	}
	must(t, os.WriteFile(mark, []byte("linux01"), 0600))
	must(t, d.Refresh(ctx))
	b, e := os.ReadFile(p)
	must(t, e)
	if string(b) != "untouched" || !d.Info().Online {
		t.Fatal("source changed or did not reconnect")
	}
	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	if d.Refresh(cancelCtx) == nil || d.Info().Files != 1 {
		t.Fatal("interrupted scan replaced cache")
	}
}
func TestBoundarySearchAndPagination(t *testing.T) {
	_, d := fixture(t)
	for _, s := range []string{"a.md", "b.MD", "c.md", ".private"} {
		must(t, os.WriteFile(filepath.Join(d.Root, s), []byte("ok"), 0600))
	}
	outside := filepath.Join(t.TempDir(), "file")
	must(t, os.WriteFile(outside, []byte("ok"), 0600))
	link := filepath.Join(d.Root, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Log("symlink creation unavailable on this host")
	}
	must(t, d.Refresh(context.Background()))
	if entries, n := d.List("", ".md", 1, 1); n != 3 || len(entries) != 1 || entries[0].Path != "b.MD" {
		t.Fatal(entries, n)
	}
	if d.Info().Files != 3 {
		t.Fatal("hidden file or link exposed")
	}
	for _, s := range []string{"..", "../file", "link", Marker, ".private", outside, "a.md/../b.MD"} {
		if _, ok := d.Lookup(s); ok {
			t.Fatal("unsafe lookup", s)
		}
	}
	if _, err := d.Open(Entry{Path: "../file"}); err == nil {
		t.Fatal("traversal")
	}
}
func TestConfig(t *testing.T) {
	c, _ := fixture(t)
	c.Devices = append(c.Devices, c.Devices[0])
	if _, e := New(c); e == nil {
		t.Fatal("duplicate ID")
	}
	c.Devices = c.Devices[:1]
	c.Cache = filepath.Join(c.Devices[0].Root, "cache")
	if _, e := New(c); e == nil {
		t.Fatal("cache in root")
	}
}
