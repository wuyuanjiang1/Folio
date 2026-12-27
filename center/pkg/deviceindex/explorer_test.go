package deviceindex

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExplorerGrant(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c, _, other := writablePair(t)
	dir := t.TempDir()
	must(t, c.initHub(dir))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	code, id, e := c.Invite("Windows", c.hub.listener.Addr().String())
	must(t, e)
	folder := t.TempDir()
	for _, name := range []string{"test 音乐.txt", ".hidden", "desktop.ini", "autorun.inf"} {
		must(t, os.WriteFile(filepath.Join(folder, name), []byte("first"), 0600))
	}
	must(t, os.WriteFile(filepath.Join(other.Root, "test.txt"), []byte("remote"), 0600))
	var l Link
	notify := make(chan Link, 1)
	done := make(chan error, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	l.Writable = true
	go func() {
		done <- l.ServeVolumes(ctx, code, []Volume{{Label: "D", Path: folder}}, nil, func(link Link) error { notify <- link; return nil }, func() {})
	}()
	var client Link
	select {
	case client = <-notify:
	case e := <-done:
		t.Fatal(e)
	case <-time.After(4 * time.Second):
		t.Fatal("pairing timeout")
	}
	waitLink(t, func() bool { return c.Find(id).Info().Online })
	if _, e = client.OpenExplorer(ctx); !errors.Is(e, ErrDenied) {
		t.Fatal("ungranted", e)
	}
	if !c.Find(id).Info().Online {
		t.Fatal("displaced existing agent")
	}
	if c.SetExplorer(other.ID, true) == nil {
		t.Fatal("non agent viewer")
	}
	must(t, c.SetExplorer(id, true))
	if !c.DeviceInfo(c.Find(id)).Explorer {
		t.Fatal("missing grant")
	}
	reloaded := Hub{dir: dir}
	reloaded.loadExplorer()
	if !reloaded.explorer[id] {
		t.Fatal("not persisted")
	}
	bad := client
	bad.Secret = strings.Repeat("0", 64)
	if _, e = bad.OpenExplorer(ctx); !errors.Is(e, ErrDenied) {
		t.Fatal("secret check", e)
	}
	bad = client
	bad.Pin = strings.Repeat("x", 43)
	if _, e = bad.OpenExplorer(ctx); e == nil {
		t.Fatal("pin check")
	}
	cl, e := client.OpenExplorer(ctx)
	must(t, e)
	defer cl.Close()
	// A full viewer pool is transient, and must not invalidate the existing
	// authorization. Invalid credentials must still get a denial.
	var extra []io.Closer
	for i := 1; i < maxDeviceViewers; i++ {
		v, err := client.OpenExplorer(ctx)
		must(t, err)
		extra = append(extra, v)
	}
	if _, err := client.OpenExplorer(ctx); !errors.Is(err, ErrExplorerBusy) {
		t.Fatalf("pool saturation: %v", err)
	}
	bad = client
	bad.Secret = strings.Repeat("0", 64)
	if _, err := bad.OpenExplorer(ctx); !errors.Is(err, ErrDenied) {
		t.Fatalf("invalid credential: %v", err)
	}
	for _, v := range extra {
		_ = v.Close()
	}
	waitLink(t, func() bool { c.hub.mu.Lock(); defer c.hub.mu.Unlock(); return len(c.hub.sessions) == 1 })
	recovered, err := client.OpenExplorer(ctx)
	must(t, err)
	_ = recovered.Close()
	ls, e := cl.ReadDir("/")
	must(t, e)
	if len(ls) != 3 {
		t.Fatalf("devices: %v", ls)
	}
	ls, e = cl.ReadDir("/Windows (本机)/D")
	must(t, e)
	if len(ls) != 1 || ls[0].Name() != "test 音乐.txt" {
		t.Fatal("unfiltered", ls)
	}
	for name, want := range map[string]string{"/Windows (本机)/D/test 音乐.txt": "first", "/另一个设备/test.txt": "remote"} {
		f, e := cl.Open(name)
		must(t, e)
		b, e := io.ReadAll(f)
		must(t, e)
		must(t, f.Close())
		if string(b) != want {
			t.Fatal("read failed")
		}
	}
	for _, name := range []string{"/Windows (本机)/D/.hidden", "/Windows (本机)/D/autorun.inf", "/另一个设备/" + Marker} {
		if _, e = cl.Open(name); e == nil {
			t.Fatal("hidden exposed")
		}
	}
	if e = cl.Mkdir("/另一个设备/no"); e == nil {
		t.Fatal("mkdir allowed")
	}
	if _, e = cl.Create("/另一个设备/write"); e == nil {
		t.Fatal("write allowed")
	}
	if e = cl.Remove("/另一个设备/test.txt"); e == nil {
		t.Fatal("delete allowed")
	}
	f, e := cl.Open("/另一个设备/test.txt")
	must(t, e)
	must(t, c.SetExplorer(id, false))
	closed := make(chan struct{})
	go func() { cl.Wait(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("revocation did not close session")
	}
	if _, e = f.ReadAt(make([]byte, 1), 0); e == nil {
		t.Fatal("read revoked handle")
	}
	if _, e = client.OpenExplorer(ctx); !errors.Is(e, ErrDenied) {
		t.Fatal("reconnection after revocation", e)
	}
	d := c.Find(id)
	if !d.Info().Online {
		t.Fatal("agent disconnected")
	}
	d.Browse(ctx, "D", "")
	if _, ok := d.Lookup("D/test 音乐.txt"); !ok {
		t.Fatal("original connection failed")
	}
	if len(d.Info().Spaces) != 1 || !d.Info().Spaces[0].ReadOnly {
		t.Fatal("read only volume not detected", d.Info().Spaces)
	}
	must(t, c.SetExplorer(id, true))
	cl2, e := client.OpenExplorer(ctx)
	must(t, e)
	defer cl2.Close()
	must(t, c.RemoveRemote(id))
	if _, e = cl2.ReadDir("/"); e == nil {
		t.Fatal("removed viewer active")
	}
	reloaded.loadExplorer()
	if reloaded.explorer[id] {
		t.Fatal("grant survived delete")
	}
	content(t, other, "test.txt", "remote")
}
