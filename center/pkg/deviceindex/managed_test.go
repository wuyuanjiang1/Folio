package deviceindex

import (
	"context"
	"errors"
	"github.com/pkg/sftp"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestManagedDiskLifecycle(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	store := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c, _, _ := writablePair(t)
	must(t, c.initHub(store))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	code, id, e := c.Invite("test node", c.hub.listener.Addr().String())
	must(t, e)
	var l Link
	if e = l.ServeEmpty(ctx, code, func(Link) error { return ErrBusy }, func() {}); !errors.Is(e, ErrBusy) {
		t.Fatal("pair", e)
	}
	if l.ID != id || l.Writable {
		t.Fatal("wrong link")
	}
	socket := filepath.Join(t.TempDir(), "disk")
	if len(socket) > 100 {
		base, e := os.Getwd()
		must(t, e)
		socket, e = filepath.Rel(base, socket)
		must(t, e)
	}
	ln, e := net.Listen("unix", socket)
	must(t, e)
	defer ln.Close()
	home, work := t.TempDir(), t.TempDir()
	must(t, os.WriteFile(filepath.Join(home, "a.txt"), []byte("normal"), 0600))
	must(t, os.Mkdir(filepath.Join(home, ".ssh"), 0700))
	must(t, os.WriteFile(filepath.Join(home, ".ssh", "secret"), []byte("guarded"), 0600))
	stats := func() (*sftp.StatVFS, error) { return diskStats(home) }
	info, e := stats()
	must(t, e)
	disk := ManagedDisk{LocalPool: LocalPool{ID: "disk-system", Name: "系统卷", Path: "/", Total: info.Frsize * info.Blocks, Free: info.Frsize * info.Bavail, Available: true, CanWrite: true}, System: true, Roots: []string{"/home/one", "/srv"}}
	roots := []ManagedRoot{{Disk: disk, Paths: map[string]string{"/home/one": home, "/srv": work}, Stats: stats}}
	go ServeManagedStorage(ln, func() ([]ManagedRoot, error) { return roots, nil })
	start := func(h *Catalog) (*Device, chan error) {
		done := make(chan error, 1)
		go func() { done <- l.ServeManaged(ctx, socket, nil) }()
		waitLink(t, func() bool {
			select {
			case err := <-done:
				t.Fatalf("link ended early %v", err)
			default:
			}
			d := h.Find(id)
			return d != nil && d.Info().Online
		})
		return h.Find(id), done
	}
	d, done := start(c)
	settings, err := c.ManagedSettings(id)
	must(t, err)
	if len(settings.Pools) != 1 || settings.Pools[0].Enabled || settings.Pools[0].Total == 0 || !settings.Online || d.Info().Writable || len(d.Info().Spaces) > 0 || c.DeviceInfo(d).Explorer {
		t.Fatal("unselected metadata or privilege leak")
	}
	if v, n := d.List("", "", 0, 100); len(v) > 0 || n > 0 {
		t.Fatal("files shared before opt-in")
	}
	base := "系统卷/home/one"
	r, err := d.root()
	must(t, err)
	for _, p := range []string{"/系统卷", "/系统卷/home/one/a.txt", "/home/one", "/slot0", "/etc", "/.link-capacity/disk-system"} {
		if _, e := r.client.Stat(p); e == nil {
			t.Fatal("unselected stat", p)
		}
	}
	if e := r.client.Mkdir("/" + base + "/test"); e == nil {
		t.Fatal("unselected write")
	}
	d.updateDiskStats(r.client)
	if a, _ := c.ManagedSettings(id); !a.Pools[0].Available || a.Revision != settings.Revision {
		t.Fatal("capacity refresh changed authorization", a)
	}
	set := func(rev string, confirm bool, selected []LocalChoice) error {
		return c.SetManaged(id, DiskChange{LocalChange{rev, selected}, confirm})
	}
	ro := []LocalChoice{{"disk-system", false}}
	rw := []LocalChoice{{"disk-system", true}}
	for _, bad := range [][]LocalChoice{nil, {{"/", false}}, {{"/etc", true}}, {{"disk-system", true}, {"disk-system", false}}} {
		if set(settings.Revision, true, bad) == nil {
			t.Fatal("invalid selection")
		}
	}
	if set(settings.Revision, false, rw) == nil {
		t.Fatal("write without confirmation")
	}
	if e := set("old", false, ro); !errors.Is(e, ErrChanged) {
		t.Fatal(e)
	}
	must(t, set(settings.Revision, false, ro))
	<-done
	d, done = start(c)
	if len(d.Info().Spaces) != 1 || !d.Info().Spaces[0].ReadOnly || d.Writable {
		t.Fatal("read-only expected", d.Info())
	}
	d.Browse(ctx, base, "")
	if body, _, e := d.Text(base + "/a.txt"); e != nil || body != "normal" {
		t.Fatal("read", body, e)
	}
	r, err = d.root()
	must(t, err)
	for _, p := range []string{"/系统卷/etc", "/系统卷/home/two", "/系统卷/home/one/.ssh", "/系统卷/home/one/.ssh/secret", "/slot0/a.txt", "/usr", "/var", "/系统卷/srv/../../Windows"} {
		if _, e := r.client.Stat(p); e == nil {
			t.Fatal("system or foreign home exposed", p)
		}
	}
	if x, e := r.client.ReadDir("/系统卷/home"); e != nil || len(x) != 1 || x[0].Name() != "one" {
		t.Fatal("other homes")
	}
	if e := r.client.Mkdir("/" + base + "/denied"); e == nil {
		t.Fatal("ro node wrote")
	}
	if e := d.Upload(ctx, base, "no.txt", 3, strings.NewReader("bad")); e == nil {
		t.Fatal("ro upload")
	}
	if set(settings.Revision, true, rw) == nil {
		t.Fatal("stale grant")
	}
	settings, e = c.ManagedSettings(id)
	must(t, e)
	must(t, set(settings.Revision, true, rw))
	<-done
	d, done = start(c)
	if !d.Writable || len(d.Info().Spaces) != 1 || d.Info().Spaces[0].ReadOnly {
		t.Fatal("write expected")
	}
	must(t, d.Upload(ctx, base, "write.txt", 2, strings.NewReader("ok")))
	d.Browse(ctx, base, "")
	if v, _, e := d.Text(base + "/write.txt"); v != "ok" || e != nil {
		t.Fatal("writable data readback", e)
	}
	must(t, c.Apply(ctx, d, act(t, d, base+"/write.txt", "trash")))
	rec, e := d.Trash()
	must(t, e)
	if len(rec) != 1 || rec[0].Path != base+"/write.txt" {
		t.Fatal("bad trash path", rec)
	}
	must(t, c.Apply(ctx, d, Action{Op: "restore", Record: rec[0].ID}))
	if e := d.Upload(ctx, "系统卷/home/two", "x", 1, strings.NewReader("x")); e == nil {
		t.Fatal("foreign user")
	}
	if e := d.Upload(ctx, base+"/.ssh", "x", 1, strings.NewReader("x")); e == nil {
		t.Fatal("hidden")
	}
	if e := d.Upload(ctx, "系统卷/etc", "x", 1, strings.NewReader("x")); e == nil {
		t.Fatal("system write")
	}
	// Fresh hub recovers the same client identity and grants from private state.
	fresh, _, _ := writablePair(t)
	must(t, fresh.initHub(store))
	defer fresh.hub.listener.Close()
	if !fresh.Find(id).Writable {
		t.Fatal("grant not persistent")
	}
	settings, e = c.ManagedSettings(id)
	must(t, e)
	must(t, set(settings.Revision, false, []LocalChoice{}))
	<-done
	d, done = start(c)
	if d.Writable || len(d.Info().Spaces) != 0 || d.Info().Files != 0 {
		t.Fatal("revocation failed")
	}
	if b, e := os.ReadFile(filepath.Join(home, "write.txt")); e != nil || string(b) != "ok" {
		t.Fatal("revocation removed files")
	}
	cancel()
	<-done
}

func TestManagedFailClosed(t *testing.T) {
	pool := ManagedDisk{LocalPool: LocalPool{ID: "disk-root", Path: "/", Name: "系统卷", Available: true, Total: 10}, Roots: []string{"/home/demo"}}
	root := ManagedRoot{Disk: pool, Paths: map[string]string{"/home/demo": t.TempDir()}, Stats: func() (*sftp.StatVFS, error) { return nil, ErrChanged }}
	for _, x := range [][]LocalChoice{nil, {{"other", false}}, {{"disk-root", true}}, {{"disk-root", false}}} {
		if v, e := makeManaged([]ManagedRoot{root}, x); e == nil {
			v.close()
			t.Fatal("mismatched or missing disk consent")
		}
	}
	plan := &DiskPlan{Selected: []LocalChoice{{"disk-root", false}}, Disks: []ManagedDisk{pool}}
	pool.Roots = []string{"/home/different"}
	if len(activePlan([]ManagedDisk{pool}, plan)) != 0 {
		t.Fatal("permission inherited by changed scope")
	}
}
