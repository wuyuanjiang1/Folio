package deviceindex

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

func policySocket(t *testing.T) net.Listener {
	t.Helper()
	socket := filepath.Join(t.TempDir(), "disk")
	if len(socket) > 100 {
		base, e := os.Getwd()
		must(t, e)
		socket, e = filepath.Rel(base, socket)
		must(t, e)
	}
	ln, err := net.Listen("unix", socket)
	must(t, err)
	t.Cleanup(func() { ln.Close() })
	return ln
}

func scopedFixture(t *testing.T) []ManagedRoot {
	t.Helper()
	home, media, work := t.TempDir(), t.TempDir(), t.TempDir()
	stats := func() (*sftp.StatVFS, error) { return diskStats(home) }
	st, err := stats()
	must(t, err)
	p := ManagedDisk{
		LocalPool: LocalPool{
			ID: "disk-one", Name: "系统卷", Path: "/", Available: true, CanWrite: true,
			Total: st.Frsize * st.Blocks, Free: st.Frsize * st.Bavail,
		},
		System: true, Roots: []string{"/home/one", "/media", "/srv"}, Limits: "wrw",
	}
	return []ManagedRoot{{Disk: p, Paths: map[string]string{"/home/one": home, "/media": media, "/srv": work}, Stats: stats}}
}

func TestManagedScopedLifecycle(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c := &Catalog{}
	must(t, c.initHub(t.TempDir()))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	ctx, shutdown := context.WithCancel(context.Background())
	defer shutdown()
	code, id, err := c.Invite("本机共享", c.hub.listener.Addr().String())
	must(t, err)
	var link Link
	if e := link.ServeEmpty(ctx, code, func(Link) error { return ErrBusy }, func() {}); !errors.Is(e, ErrBusy) {
		t.Fatal(e)
	}
	roots := scopedFixture(t)
	home, work := roots[0].Paths["/home/one"], roots[0].Paths["/srv"]
	must(t, os.WriteFile(filepath.Join(home, "private.txt"), []byte("data"), 0600))
	ln := policySocket(t)
	go ServeManagedStorage(ln, func() ([]ManagedRoot, error) { return roots, nil })
	socket := ln.Addr().String()
	inventory, err := ManagedInventory(ctx, socket)
	must(t, err)
	if len(inventory) != 1 || inventory[0].Limits != "wrw" {
		t.Fatal(inventory)
	}
	connect := func(modes string, expected []LocalChoice) (*Device, func()) {
		t.Helper()
		live, cancel := context.WithCancel(ctx)
		finished := make(chan error, 1)
		ready := make(chan []LocalChoice, 1)
		go func() {
			finished <- link.ServeManagedPolicy(live, socket, ManagedPolicy{
				Limits: func(disks []ManagedDisk) ([]string, error) {
					if !reflect.DeepEqual(disks, inventory) {
						return nil, ErrChanged
					}
					return []string{modes}, nil
				},
				Ready: func(grant []LocalChoice) { ready <- grant },
			})
		}()
		select {
		case grants := <-ready:
			if !reflect.DeepEqual(grants, expected) {
				t.Fatalf("center grant %v, expected %v", grants, expected)
			}
		case err := <-finished:
			t.Fatal("link startup", err)
		case <-time.After(3 * time.Second):
			t.Fatal("link startup timeout")
		}
		waitLink(t, func() bool {
			d := c.Find(id)
			s, _ := c.ManagedSettings(id)
			return d != nil && d.Info().Online && s.Online && s.Pools[0].Limits == modes
		})
		return c.Find(id), func() {
			t.Helper()
			cancel()
			select {
			case <-finished:
			case <-time.After(3 * time.Second):
				t.Fatal("relay did not stop")
			}
			waitLink(t, func() bool {
				s, _ := c.ManagedSettings(id)
				return !s.Online
			})
		}
	}
	grant := func(choices []LocalChoice) {
		t.Helper()
		s, e := c.ManagedSettings(id)
		must(t, e)
		must(t, c.SetManaged(id, DiskChange{LocalChange: LocalChange{Revision: s.Revision, Selected: choices}, ConfirmWrite: true}))
	}
	rw := []LocalChoice{{ID: "disk-one", Writable: true}}
	ro := []LocalChoice{{ID: "disk-one"}}
	d, stop := connect("wrw", []LocalChoice{})
	if info := c.DeviceInfo(d); info.Writable || info.Disks[0].Enabled || len(info.Disks[0].Roots) != 0 {
		t.Fatal("shared without hub grant", info)
	}
	grant(rw)
	stop()
	d, stop = connect("wrw", rw)
	plan := d.remote.spec.Plan
	if plan.Disks[0].Limits != "" {
		t.Fatal("temporary limit persisted")
	}
	const homeBase = "系统卷/home/one"
	const workBase = "系统卷/srv"
	const mediaBase = "系统卷/media"
	if err := d.Upload(ctx, mediaBase, "never.txt", 1, strings.NewReader("x")); err == nil {
		t.Fatal("writable sibling overrode read-only root")
	}
	for _, base := range []string{homeBase, workBase} {
		must(t, d.Upload(ctx, base, "bin.txt", 2, strings.NewReader("ok")))
		d.Browse(ctx, base, "")
		must(t, c.Apply(ctx, d, act(t, d, base+"/bin.txt", "trash")))
	}
	items, err := d.Trash()
	must(t, err)
	if len(items) != 2 {
		t.Fatal("missing recycle entries", items)
	}
	records := map[string]string{}
	for _, rec := range items {
		records[rec.Path] = rec.ID
	}
	d.Browse(ctx, homeBase, "")
	if _, ok := d.Lookup(homeBase + "/private.txt"); !ok {
		t.Fatal("fixture not indexed")
	}
	old, err := d.root()
	must(t, err)
	handle, err := old.client.Open("/" + homeBase + "/private.txt")
	must(t, err)
	stop()
	d, stop = connect("-rr", rw)
	if _, err := handle.Read(make([]byte, 1)); err == nil {
		t.Fatal("old file handle survived revocation")
	}
	handle.Close()
	if _, n := d.List(homeBase, "", 0, 100); n != 0 {
		t.Fatal("stale metadata after scope change")
	}
	info := c.DeviceInfo(d)
	if info.Writable || len(info.Spaces) != 1 || !info.Spaces[0].ReadOnly || info.Disks[0].Limits != "rr" ||
		!reflect.DeepEqual(info.Disks[0].Roots, []string{"/media", "/srv"}) {
		t.Fatal("incorrect read-only view", info)
	}
	s, err := c.ManagedSettings(id)
	must(t, err)
	if !s.Pools[0].Writable || len(s.Pools[0].Roots) != 3 || s.Pools[0].Limits != "-rr" {
		t.Fatal("center selection overwritten", s)
	}
	r, err := d.root()
	must(t, err)
	if _, e := r.client.Stat("/" + homeBase + "/private.txt"); e == nil {
		t.Fatal("disabled root exposed")
	}
	if e := r.client.Mkdir("/" + workBase + "/forbidden"); e == nil {
		t.Fatal("read-only directory writable")
	}
	if e := r.client.Mkdir("/" + trash + "/" + key()); e == nil {
		t.Fatal("read-only session accepted recycle metadata")
	}
	// The same effective permission check as Upload/Apply now rejects
	// the request before opening storage, including for managed agents.
	if list, e := d.Trash(); e != ErrDenied || len(list) != 0 {
		t.Fatal("read-only recycle leak", list, e)
	}
	for _, rec := range items {
		if _, e := r.client.Stat("/" + trash + "/" + rec.ID + "/data"); e == nil {
			t.Fatal("disabled recycle accessible by ID")
		}
		if e := c.Apply(ctx, d, Action{Op: "restore", Record: rec.ID}); e == nil {
			t.Fatal("read-only restore")
		}
	}
	stop()
	d, stop = connect("---", rw)
	info = c.DeviceInfo(d)
	if !info.Online || info.Disks[0].Enabled || info.Writable || len(info.Spaces) > 0 || info.Files > 0 {
		t.Fatal("paused view", info)
	}
	r, err = d.root()
	must(t, err)
	if list, e := r.client.ReadDir("/"); e != nil || len(list) != 0 {
		t.Fatal("paused listing", list, e)
	}
	// The same effective permission check as Upload/Apply now rejects
	// the request before opening storage, including for managed agents.
	if list, e := d.Trash(); e != ErrDenied || len(list) != 0 {
		t.Fatal("paused recycle listing", list, e)
	}
	stop()
	d, stop = connect("--w", rw)
	if d.remote.spec.Plan != plan || len(d.remote.spec.Plan.Selected) != 1 || !d.remote.spec.Plan.Selected[0].Writable {
		t.Fatal("local changes rewrote the persistent grant")
	}
	items, err = d.Trash()
	must(t, err)
	if len(items) != 1 || items[0].ID != records[workBase+"/bin.txt"] {
		t.Fatal("wrong recycle scope", items)
	}
	if e := c.Apply(ctx, d, Action{Op: "restore", Record: records[homeBase+"/bin.txt"]}); e == nil {
		t.Fatal("restored into disabled directory")
	}
	must(t, c.Apply(ctx, d, Action{Op: "restore", Record: items[0].ID}))
	if b, err := os.ReadFile(filepath.Join(work, "bin.txt")); err != nil || string(b) != "ok" {
		t.Fatal("resume did not restore file", string(b), err)
	}
	grant(ro)
	stop()
	d, stop = connect("wrw", ro)
	info = c.DeviceInfo(d)
	if info.Writable || info.Disks[0].Limits != "rrr" {
		t.Fatal("center read-only grant overridden", info)
	}
	r, err = d.root()
	must(t, err)
	if e := r.client.Mkdir("/" + workBase + "/blocked"); e == nil {
		t.Fatal("center read-only grant bypass")
	}
	stop()
}

func TestManagedScopedCompatibilityAndValidation(t *testing.T) {
	roots := scopedFixture(t)
	rw := []LocalChoice{{ID: roots[0].Disk.ID, Writable: true}}
	for _, limits := range [][]string{{}, {"w"}, {"wwr"}, {"wrw", ""}, {"?rr"}, {"/etc"}} {
		if a, err := makeScopedStorage(roots, rw, limits); err == nil {
			a.close()
			t.Fatalf("unsafe limits accepted: %v", limits)
		}
	}
	// A legacy node still receives a whole-disk grant, limited by the actual
	// capability of each directory on a new adapter.
	legacy, err := makeManaged(roots, rw)
	must(t, err)
	defer legacy.close()
	if legacy.Filecmd(&sftp.Request{Method: "Mkdir", Filepath: "/系统卷/media/denied"}) == nil {
		t.Fatal("legacy mode promoted filesystem read-only to read/write")
	}
	must(t, legacy.Filecmd(&sftp.Request{Method: "Mkdir", Filepath: "/系统卷/srv/legacy"}))
	roots[0].Disk.Limits = ""
	if a, err := makeScopedStorage(roots, rw, []string{"---"}); err == nil {
		a.close()
		t.Fatal("missing adapter support")
	}
	ln := policySocket(t)
	go ServeManagedStorage(ln, func() ([]ManagedRoot, error) { return roots, nil })
	if _, err := ManagedInventory(context.Background(), ln.Addr().String()); !errors.Is(err, ErrDenied) {
		t.Fatal("legacy adapter accepted by scoped client", err)
	}
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	go sendFrame(server, scopedRequest{Version: 1, Selected: rw, Limits: []string{"---"}})
	var plain []LocalChoice
	if readFrame(client, &plain) == nil {
		t.Fatal("old adapter could ignore a scoped request's limits")
	}
}
