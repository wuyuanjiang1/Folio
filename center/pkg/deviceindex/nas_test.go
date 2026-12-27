package deviceindex

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalSelection(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "srv")
	if len(socket) > 100 {
		// AF_UNIX names must fit sockaddr_un even in long source paths.
		base, err := os.Getwd()
		must(t, err)
		socket, err = filepath.Rel(base, socket)
		must(t, err)
	}
	l, err := net.Listen("unix", socket)
	must(t, err)
	defer l.Close()
	t.Setenv("CR_LOCAL_SOCKET", socket)
	a, b := t.TempDir(), t.TempDir()
	must(t, os.WriteFile(filepath.Join(a, "probe.txt"), []byte("keep"), 0600))
	roots := []LocalRoot{{ID: "local-1", Name: "NAS 1", Path: a}, {ID: "local-2", Name: "NAS 2", Path: b, ReadOnly: true}}
	go ServeNAS(l, roots, func(r LocalRoot, f *os.Root) (bool, error) { return true, nil })
	c, _, _ := writablePair(t)
	config := t.TempDir()
	must(t, c.initHub(config))
	get := func() LocalSettings { v, e := c.LocalSettings(); must(t, e); return v }
	v := get()
	if len(v.Pools) != 2 || v.Pools[0].Enabled || v.Pools[1].CanWrite || v.Pools[0].Total == 0 || c.Find("local-1") != nil {
		t.Fatalf("initial %+v", v)
	}
	set := func(rev string, items ...LocalChoice) error { _, e := c.SetLocal(LocalChange{rev, items}); return e }
	for _, bad := range [][]LocalChoice{{{"/etc", true}}, {{"local-1", true}, {"local-2", true}}, {{"local-1", true}, {"local-1", false}}} {
		if set(v.Revision, bad...) == nil || c.Find("local-1") != nil {
			t.Fatal("invalid batch accepted")
		}
	}
	must(t, set(v.Revision, LocalChoice{"local-1", false}, LocalChoice{"local-2", false}))
	if !errors.Is(set(v.Revision, LocalChoice{"local-1", true}), ErrChanged) {
		t.Fatal("stale")
	}
	ctx := context.Background()
	d := c.Find("local-1")
	waitLink(t, func() bool { return d.Info().Online })
	if len(d.Info().Spaces) != 1 {
		t.Fatal("no space")
	}
	if s, _, e := d.Text("probe.txt"); e != nil || s != "keep" {
		t.Fatal("read", e)
	}
	if d.Upload(ctx, "", "write.txt", 1, strings.NewReader("x")) == nil {
		t.Fatal("read only")
	}
	r, e := d.root()
	must(t, e)
	if r.Mkdir("forbidden", 0700) == nil {
		t.Fatal("helper allowed write")
	}
	r.Close()
	must(t, set(get().Revision, LocalChoice{"local-1", true}))
	if _, e = d.root(); e == nil || c.Find("local-2") != nil {
		t.Fatal("old mapping not revoked")
	}
	d = c.Find("local-1")
	waitLink(t, func() bool { return d.Info().Online })
	must(t, d.Upload(ctx, "", "write.txt", 1, strings.NewReader("x")))
	if b, e := os.ReadFile(filepath.Join(a, "write.txt")); e != nil || string(b) != "x" {
		t.Fatal("write")
	}
	again, _, _ := writablePair(t)
	must(t, again.initHub(config))
	waitLink(t, func() bool { return again.Find("local-1").Info().Online })
	if !again.Find("local-1").Writable {
		t.Fatal("lost permission")
	}
	d.writer.Lock()
	e = set(get().Revision, LocalChoice{"local-1", false})
	d.writer.Unlock()
	if !errors.Is(e, ErrBusy) {
		t.Fatal("busy", e)
	}
	must(t, set(get().Revision, LocalChoice{"local-1", false}))
	if d.Upload(ctx, "", "other.txt", 1, strings.NewReader("x")) == nil {
		t.Fatal("stale writer")
	}
	_, e = c.SetLocal(LocalChange{get().Revision, []LocalChoice{}})
	must(t, e)
	if c.Find("local-1") != nil {
		t.Fatal("still listed")
	}
	if b, e := os.ReadFile(filepath.Join(a, "probe.txt")); e != nil || string(b) != "keep" {
		t.Fatal("original changed")
	}
}
