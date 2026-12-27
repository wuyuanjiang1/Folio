package deviceindex

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writablePair(t *testing.T) (*Catalog, *Device, *Device) {
	t.Helper()
	c, _ := fixture(t)
	c.Devices[0].Writable = true
	root := t.TempDir()
	must(t, os.WriteFile(filepath.Join(root, Marker), []byte("other"), 0600))
	c.Devices = append(c.Devices, Source{ID: "other", Name: "另一个设备", Root: root, Writable: true})
	cat, e := New(c)
	must(t, e)
	for _, d := range cat.Devices {
		must(t, d.Refresh(context.Background()))
	}
	return cat, cat.Devices[0], cat.Devices[1]
}
func act(t *testing.T, d *Device, p, op string) Action {
	t.Helper()
	d.mu.RLock()
	defer d.mu.RUnlock()
	i, ok := d.data.paths[p]
	if !ok {
		t.Fatal("missing", p)
	}
	e := d.data.Entries[i]
	return Action{Op: op, Path: p, Name: filepath.Base(p), Dir: e.Dir, Size: e.Size, Modified: e.Modified}
}
func content(t *testing.T, d *Device, p, want string) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(d.Root, p))
	must(t, err)
	if string(b) != want {
		t.Fatal("content mismatch", p)
	}
}
func TestWriteLifecycle(t *testing.T) {
	c, d, _ := writablePair(t)
	ctx := context.Background()
	must(t, c.Apply(ctx, d, Action{Op: "mkdir", Name: "文档"}))
	must(t, d.Upload(ctx, "文档", "中文.txt", 3, strings.NewReader("old")))
	if err := d.Upload(ctx, "文档", "中文.txt", 3, strings.NewReader("new")); !errors.Is(err, ErrExists) {
		t.Fatal("overwrote", err)
	}
	a := act(t, d, "文档/中文.txt", "edit")
	_, v, e := d.Text(a.Path)
	must(t, e)
	a.Version = v
	a.Text = "updated"
	must(t, c.Apply(ctx, d, a))
	content(t, d, a.Path, "updated")
	bin, e := d.Trash()
	must(t, e)
	if len(bin) != 1 || bin[0].Reason != "edit" {
		t.Fatal(bin)
	}
	restore := Action{Op: "restore", Record: bin[0].ID}
	if e = c.Apply(ctx, d, restore); !errors.Is(e, ErrExists) {
		t.Fatal(e)
	}
	ren := act(t, d, a.Path, "rename")
	ren.Name = "renamed.txt"
	must(t, c.Apply(ctx, d, ren))
	must(t, c.Apply(ctx, d, restore))
	content(t, d, a.Path, "old")
	content(t, d, "文档/renamed.txt", "updated")
	must(t, c.Apply(ctx, d, act(t, d, "文档", "trash")))
	if d.Info().Files != 0 {
		t.Fatal("trash indexed")
	}
	bin, e = d.Trash()
	must(t, e)
	if len(bin) != 1 {
		t.Fatal(bin)
	}
	must(t, c.Apply(ctx, d, Action{Op: "restore", Record: bin[0].ID}))
	content(t, d, a.Path, "old")
}
func TestStaleAndFailedWrites(t *testing.T) {
	c, d, to := writablePair(t)
	ctx := context.Background()
	must(t, d.Upload(ctx, "", "a.txt", 3, strings.NewReader("old")))
	a := act(t, d, "a.txt", "edit")
	_, v, e := d.Text(a.Path)
	must(t, e)
	a.Version = v
	a.Text = "web"
	file := filepath.Join(d.Root, a.Path)
	must(t, os.WriteFile(file, []byte("new"), 0600))
	must(t, os.Chtimes(file, a.Modified, a.Modified))
	if e = c.Apply(ctx, d, a); !errors.Is(e, ErrConflict) {
		t.Fatal("stale edit", e)
	}
	content(t, d, a.Path, "new")
	if err := d.Upload(ctx, "", "short", 100, strings.NewReader("partial")); err == nil {
		t.Fatal("short upload")
	}
	if _, e = os.Stat(filepath.Join(d.Root, "short")); !os.IsNotExist(e) {
		t.Fatal("partial visible")
	}
	for _, name := range []string{".cloudreve-device-id", "../oops", "..", "a/b", "foo:bar", "/etc", "a\\b", "hidden."} {
		if e = d.Upload(ctx, "", name, 0, strings.NewReader("")); e == nil {
			t.Fatal("bad name", name)
		}
	}
	other := t.TempDir()
	if err := os.Symlink(other, filepath.Join(d.Root, "link")); err == nil {
		if e = d.Upload(ctx, "link", "test", 0, strings.NewReader("")); e == nil {
			t.Fatal("symlink")
		}
	}
	must(t, os.Remove(filepath.Join(to.Root, Marker)))
	a = act(t, d, a.Path, "move")
	a.To = to.ID
	if e = c.Apply(ctx, d, a); e == nil {
		t.Fatal("offline move")
	}
	content(t, d, a.Path, "new")
	d.Writable = false
	if e = c.Apply(ctx, d, act(t, d, a.Path, "trash")); !errors.Is(e, ErrDenied) {
		t.Fatal("read-only deletion", e)
	}
	if e = d.Upload(ctx, "", "x", 0, strings.NewReader("")); !errors.Is(e, ErrDenied) {
		t.Fatal("read-only upload", e)
	}
	content(t, d, a.Path, "new")
}
func TestTransfer(t *testing.T) {
	c, d, dst := writablePair(t)
	ctx := context.Background()
	must(t, c.Apply(ctx, d, Action{Op: "mkdir", Name: "books"}))
	must(t, c.Apply(ctx, d, Action{Op: "mkdir", Name: "blank", Path: "books"}))
	must(t, d.Upload(ctx, "books", "log.txt", 5, strings.NewReader("hello")))
	a := act(t, d, "books", "copy")
	a.To = dst.ID
	must(t, c.Apply(ctx, d, a))
	content(t, dst, "books/log.txt", "hello")
	if e := c.Apply(ctx, d, a); !errors.Is(e, ErrExists) {
		t.Fatal("overwrite", e)
	}
	a.Op = "move"
	a.Name = "moved"
	stop, cancel := context.WithCancel(ctx)
	cancel()
	if c.Apply(stop, d, a) == nil {
		t.Fatal("cancelled transfer")
	}
	content(t, d, "books/log.txt", "hello")
	must(t, c.Apply(ctx, d, a))
	content(t, dst, "moved/log.txt", "hello")
	if st, err := os.Stat(filepath.Join(dst.Root, "moved/blank")); err != nil || !st.IsDir() {
		t.Fatal("missing empty dir")
	}
	if _, err := os.Stat(filepath.Join(d.Root, "books")); !os.IsNotExist(err) {
		t.Fatal("original not moved")
	}
	bin, e := d.Trash()
	must(t, e)
	if len(bin) != 1 || bin[0].Reason != "move" {
		t.Fatal(bin)
	}
	must(t, c.Apply(ctx, d, Action{Op: "restore", Record: bin[0].ID}))
	content(t, d, "books/log.txt", "hello")
	b := act(t, d, "books/log.txt", "move")
	b.To = d.ID
	must(t, c.Apply(ctx, d, b))
	content(t, d, "log.txt", "hello")
	a = act(t, d, "books", "copy")
	a.Target = "books"
	a.To = d.ID
	if c.Apply(ctx, d, a) == nil {
		t.Fatal("recursive copy accepted")
	}
}
func TestNoClobber(t *testing.T) {
	_, d, _ := writablePair(t)
	r, err := d.root()
	must(t, err)
	defer r.Close()
	must(t, r.WriteFile("a", []byte("a"), 0600))
	must(t, r.WriteFile("b", []byte("b"), 0600))
	f, e := folder(r, ".")
	must(t, e)
	defer f.Close()
	if noReplace(f.File, "a", f.File, "b") == nil {
		t.Fatal("collision accepted")
	}
	content(t, d, "a", "a")
	content(t, d, "b", "b")
}
func TestOfflineMarkerDuringUpload(t *testing.T) {
	_, d, _ := writablePair(t)
	src := &duringRead{f: func() { must(t, os.Remove(filepath.Join(d.Root, Marker))) }, Reader: strings.NewReader("text")}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if e := d.Upload(ctx, "", "a.txt", 4, src); !errors.Is(e, ErrChanged) {
		t.Fatal(e)
	}
	files, e := os.ReadDir(d.Root)
	must(t, e)
	if len(files) > 0 {
		t.Fatal("uncommitted files left", files)
	}
}

type duringRead struct {
	f func()
	*strings.Reader
}

func (s *duringRead) Read(b []byte) (int, error) {
	if s.f != nil {
		s.f()
		s.f = nil
	}
	return s.Reader.Read(b)
}
