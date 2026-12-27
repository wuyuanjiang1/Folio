package deviceindex

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

// Regression tests for read-only managed volumes: capacity reporting, write
// ceilings, DeviceInfo consistency, and trash visibility. All fixture data is
// fictional and created under t.TempDir().

func TestManagedReadOnlyStatVFSMatrix(t *testing.T) {
	mkRoot := func(id, name, adapterLimits string, canWrite bool, roots ...string) ManagedRoot {
		paths := map[string]string{}
		for _, r := range roots {
			dir := t.TempDir()
			must(t, os.WriteFile(filepath.Join(dir, "keep.txt"), []byte("keep"), 0600))
			paths[r] = dir
		}
		return ManagedRoot{
			Disk: ManagedDisk{
				LocalPool: LocalPool{ID: id, Name: name, Path: "/", Available: true, CanWrite: canWrite, Total: 4096 * 1000, Free: 4096 * 400},
				Roots:     roots,
				Limits:    adapterLimits,
			},
			Paths: paths,
			Stats: func() (*sftp.StatVFS, error) {
				return &sftp.StatVFS{Frsize: 4096, Bsize: 4096, Blocks: 1000, Bavail: 400, Bfree: 500, Fsid: 7}, nil
			},
		}
	}

	cases := []struct {
		name         string
		root         ManagedRoot
		limits       []string
		sel          []LocalChoice
		topVisible   bool
		topRO        bool
		sessionWrite bool
	}{
		{
			name: "center rw + local all ro", root: mkRoot("disk-a", "卷A", "rr", true, "/a", "/b"),
			limits: []string{"rr"}, sel: []LocalChoice{{ID: "disk-a", Writable: true}}, topVisible: true, topRO: true,
		},
		{
			name: "center ro + local rw", root: mkRoot("disk-a", "卷A", "ww", true, "/a", "/b"),
			limits: []string{"ww"}, sel: []LocalChoice{{ID: "disk-a", Writable: false}}, topVisible: true, topRO: true,
		},
		{
			name: "mixed rw center rw", root: mkRoot("disk-a", "卷A", "ww", true, "/a", "/b"),
			limits: []string{"rw"}, sel: []LocalChoice{{ID: "disk-a", Writable: true}}, topVisible: true, sessionWrite: true,
		},
		{
			name: "mixed rw center ro", root: mkRoot("disk-a", "卷A", "ww", true, "/a", "/b"),
			limits: []string{"rw"}, sel: []LocalChoice{{ID: "disk-a", Writable: false}}, topVisible: true, topRO: true,
		},
		{
			name: "partially disabled root -r", root: mkRoot("disk-a", "卷A", "ww", true, "/a", "/b"),
			limits: []string{"-r"}, sel: []LocalChoice{{ID: "disk-a", Writable: true}}, topVisible: true, topRO: true,
		},
		{
			name: "all roots disabled -", root: mkRoot("disk-a", "卷A", "w", true, "/a"),
			limits: []string{"-"}, sel: []LocalChoice{{ID: "disk-a", Writable: true}}, topVisible: false, topRO: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, err := makeScopedStorage([]ManagedRoot{tc.root}, tc.sel, tc.limits)
			must(t, err)
			defer s.close()
			p := tc.root.Disk

			st, err := s.StatVFS(&sftp.Request{Method: "StatVFS", Filepath: "/" + p.Name})
			if tc.topVisible {
				must(t, err)
				if (st.Flag&1 != 0) != tc.topRO || st.Blocks != 1000 || st.Bavail != 400 {
					t.Fatalf("top StatVFS flag=%d blocks=%d bavail=%d", st.Flag, st.Blocks, st.Bavail)
				}
			} else if err == nil {
				t.Fatal("all-disabled volume unexpectedly served top-level StatVFS")
			}

			// capacityPath is the internal capacity query used by managed disk settings:
			// even closed/unselected disks still report capacity; RO flag reflects effective write.
			stCap, err := s.StatVFS(&sftp.Request{Method: "StatVFS", Filepath: capacityPath + p.ID})
			must(t, err)
			if stCap.Blocks != 1000 || (stCap.Flag&1 != 0) != tc.topRO {
				t.Fatalf("capacityPath StatVFS flag=%d blocks=%d", stCap.Flag, stCap.Blocks)
			}
			if s.writable != tc.sessionWrite {
				t.Fatalf("session writable=%v want %v", s.writable, tc.sessionWrite)
			}
		})
	}

	// Sanity check on Go map semantics underlying s.selected[p.ID].
	m := map[string]bool{}
	m["x"] = m["x"] || false
	if v, ok := m["x"]; !ok || v {
		t.Fatalf("unexpected map lookup: v=%v ok=%v", v, ok)
	}
}

type roManagedFixture struct {
	c      *Catalog
	id     string
	link   Link
	socket string
	roots  []ManagedRoot
	dirs   map[string]string
	cancel context.CancelFunc
	done   chan error
	modes  []string
}

func newROManagedFixture(t *testing.T, roots []ManagedRoot, dirs map[string]string, sockDir string) *roManagedFixture {
	t.Helper()
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c := &Catalog{}
	must(t, c.initHub(t.TempDir()))
	must(t, c.hub.listen())
	t.Cleanup(func() { c.hub.listener.Close() })

	code, id, err := c.Invite("只读测试节点", c.hub.listener.Addr().String())
	must(t, err)
	var link Link
	if e := link.ServeEmpty(context.Background(), code, func(Link) error { return ErrBusy }, func() {}); !errors.Is(e, ErrBusy) {
		t.Fatal("pair", e)
	}
	sock := filepath.Join(sockDir, "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		cwd, _ := os.Getwd()
		rel, _ := filepath.Rel(cwd, sock)
		ln, err = net.Listen("unix", rel)
	}
	must(t, err)
	t.Cleanup(func() { ln.Close() })
	go ServeManagedStorage(ln, func() ([]ManagedRoot, error) { return roots, nil })

	f := &roManagedFixture{c: c, id: id, link: link, socket: ln.Addr().String(), roots: roots, dirs: dirs}
	t.Cleanup(func() { f.stopLink(t) })
	return f
}

func (f *roManagedFixture) stopLink(t *testing.T) {
	t.Helper()
	if f.cancel == nil {
		return
	}
	f.cancel()
	select {
	case <-f.done:
	case <-time.After(5 * time.Second):
		t.Fatal("managed link did not stop")
	}
	f.cancel, f.done = nil, nil
	waitLink(t, func() bool {
		s, err := f.c.ManagedSettings(f.id)
		return err == nil && !s.Online
	})
}

func (f *roManagedFixture) startLink(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	ready := make(chan struct{}, 1)
	modes := append([]string(nil), f.modes...)
	go func() {
		done <- f.link.ServeManagedPolicy(ctx, f.socket, ManagedPolicy{
			Limits: func(disks []ManagedDisk) ([]string, error) {
				out := make([]string, len(disks))
				copy(out, modes)
				return out, nil
			},
			Ready: func([]LocalChoice) { ready <- struct{}{} },
		})
	}()
	f.cancel, f.done = cancel, done
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("managed link failed before ready: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("managed link ready timeout")
	}
	f.waitOnline(t, modes)
}

func (f *roManagedFixture) waitOnline(t *testing.T, modes []string) {
	t.Helper()
	waitLink(t, func() bool {
		d := f.c.Find(f.id)
		if d == nil || !d.Info().Online {
			return false
		}
		s, err := f.c.ManagedSettings(f.id)
		if err != nil || !s.Online || len(s.Pools) != len(modes) {
			return false
		}
		for i, p := range s.Pools {
			if p.Limits != modes[i] {
				return false
			}
		}
		return !d.Info().Scanning
	})
	time.Sleep(30 * time.Millisecond)
}

func (f *roManagedFixture) apply(t *testing.T, modes []string, grant []LocalChoice) *Device {
	t.Helper()
	f.stopLink(t)
	f.modes = modes
	f.startLink(t)
	if grant != nil {
		s, err := f.c.ManagedSettings(f.id)
		must(t, err)
		must(t, f.c.SetManaged(f.id, DiskChange{
			LocalChange:  LocalChange{Revision: s.Revision, Selected: grant},
			ConfirmWrite: true,
		}))
		f.stopLink(t)
		f.startLink(t)
	}
	d := f.c.Find(f.id)
	d.Browse(context.Background(), "", "")
	return d
}

func TestManagedReadOnlyPermissionsCapacityAndTrash(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	mkDir := func(name string) string {
		p := filepath.Join(base, name)
		must(t, os.MkdirAll(p, 0700))
		must(t, os.WriteFile(filepath.Join(p, "keep.txt"), []byte("keep-"+name), 0600))
		return p
	}
	roA, roB := mkDir("roA"), mkDir("roB")
	mixRO, mixRW := mkDir("mixRO"), mkDir("mixRW")
	statsFn := func() (*sftp.StatVFS, error) { return diskStats(base) }

	roots := []ManagedRoot{
		{
			Disk: ManagedDisk{
				LocalPool: LocalPool{ID: "disk-allro", Name: "全只读卷", Path: "/", Available: true, CanWrite: true, Total: 4096 * 1000, Free: 4096 * 400},
				Roots:     []string{"/roA", "/roB"}, Limits: "rr",
			},
			Paths: map[string]string{"/roA": roA, "/roB": roB}, Stats: statsFn,
		},
		{
			Disk: ManagedDisk{
				LocalPool: LocalPool{ID: "disk-mix", Name: "混合卷", Path: "/", Available: true, CanWrite: true, Total: 4096 * 2000, Free: 4096 * 800},
				Roots:     []string{"/mixro", "/mixrw"}, Limits: "ww",
			},
			Paths: map[string]string{"/mixro": mixRO, "/mixrw": mixRW}, Stats: statsFn,
		},
	}
	f := newROManagedFixture(t, roots, nil, base)
	rwAll := []LocalChoice{{ID: "disk-allro", Writable: true}, {ID: "disk-mix", Writable: true}}

	spaces := func(inf Info) map[string]Space {
		m := map[string]Space{}
		for _, sp := range inf.Spaces {
			m[sp.Path] = sp
		}
		return m
	}
	mustFail := func(label string, err error) {
		t.Helper()
		if err == nil {
			t.Fatalf("%s unexpectedly succeeded", label)
		}
	}

	// 1. Center RW + disk-allro local all RO; disk-mix local mixed rw (mixro=r, mixrw=w).
	d := f.apply(t, []string{"rr", "rw"}, rwAll)
	info := f.c.DeviceInfo(d)
	if info.Writable != true {
		t.Fatalf("DeviceInfo.Writable should be true when mixed disk has a rw root")
	}
	sp := spaces(info)
	if s, ok := sp["全只读卷"]; !ok || !s.ReadOnly || s.Total == 0 {
		t.Fatalf("all-RO volume top-level Space must exist, be ReadOnly and non-zero: %+v", s)
	}
	if s, ok := sp["混合卷"]; !ok || s.ReadOnly || s.Total == 0 {
		t.Fatalf("mixed volume top-level Space must have capacity and ReadOnly=false: %+v", s)
	}
	r, err := d.root()
	must(t, err)
	for _, p := range []string{"/全只读卷", capacityPath + "disk-allro"} {
		st, e := r.client.StatVFS(p)
		must(t, e)
		if st.Flag&1 == 0 || st.Blocks == 0 {
			t.Fatalf("StatVFS(%s) expected read-only flag and capacity: %+v", p, st)
		}
	}
	// Unauthorized paths (unshared roots, slot internals, raw capacity path as file) stay hidden.
	for _, p := range []string{"/slot0", "/slot0/keep.txt", "/全只读卷/home", capacityPath + "disk-allro/keep.txt"} {
		_, e := r.client.Stat(p)
		mustFail("Stat of hidden/unauthorized path "+p, e)
	}
	// Writes on all-RO volume and RO root of mixed volume must fail; RW root write succeeds.
	mustFail("Upload to all-RO volume", d.Upload(ctx, "全只读卷/roA", "no.txt", 2, strings.NewReader("no")))
	mustFail("Apply mkdir on all-RO volume", f.c.Apply(ctx, d, Action{Op: "mkdir", Path: "全只读卷/roA", Name: "no"}))
	mustFail("Upload to RO root of mixed volume", d.Upload(ctx, "混合卷/mixro", "no.txt", 2, strings.NewReader("no")))
	mustFail("SFTP Mkdir on RO root", r.client.Mkdir("/全只读卷/roB/no"))
	must(t, d.Upload(ctx, "混合卷/mixrw", "ok.txt", 2, strings.NewReader("ok")))

	// Cross-root move out of RO root fails and leaves source intact; copy from RO root to RW root works.
	must(t, os.WriteFile(filepath.Join(mixRO, "src.txt"), []byte("payload"), 0600))
	d.Browse(ctx, "混合卷/mixro", "")
	d.Browse(ctx, "混合卷/mixrw", "")
	mustFail("move from RO root to RW root", f.c.Apply(ctx, d, act(t, d, "混合卷/mixro/src.txt", "move")))
	if b, err := os.ReadFile(filepath.Join(mixRO, "src.txt")); err != nil || string(b) != "payload" {
		t.Fatalf("source on RO root altered: %q %v", b, err)
	}
	cAct := act(t, d, "混合卷/mixro/src.txt", "copy")
	cAct.To, cAct.Target, cAct.Name = d.ID, "混合卷/mixrw", "copied.txt"
	must(t, f.c.Apply(ctx, d, cAct))
	if b, err := os.ReadFile(filepath.Join(mixRW, "copied.txt")); err != nil || string(b) != "payload" {
		t.Fatalf("copy from RO root to RW root mismatch: %q %v", b, err)
	}

	// 2. Center RO + local RW on disk-mix (grant only disk-mix RO).
	d = f.apply(t, []string{"rr", "ww"}, []LocalChoice{{ID: "disk-mix", Writable: false}})
	info = f.c.DeviceInfo(d)
	if info.Writable || d.Writable {
		t.Fatalf("center RO grant must report Writable=false: info=%v d=%v", info.Writable, d.Writable)
	}
	var mixEff ManagedDisk
	for _, md := range info.Disks {
		if md.ID == "disk-mix" {
			mixEff = md
		}
	}
	if mixEff.Writable || mixEff.CanWrite || mixEff.Limits != "rr" || !mixEff.Enabled {
		t.Fatalf("center RO grant did not clamp Effective limits to read-only: %+v", mixEff)
	}
	if s, ok := spaces(info)["混合卷"]; !ok || !s.ReadOnly || s.Total == 0 {
		t.Fatalf("center-RO volume top-level Space must be ReadOnly with capacity: %+v", s)
	}
	r, err = d.root()
	must(t, err)
	stMix, e := r.client.StatVFS("/混合卷")
	must(t, e)
	if stMix.Flag&1 == 0 {
		t.Fatalf("StatVFS(/混合卷) must carry RO flag under center RO: %+v", stMix)
	}
	mustFail("Upload under center RO", d.Upload(ctx, "混合卷/mixrw", "no.txt", 2, strings.NewReader("no")))
	mustFail("SFTP Mkdir under center RO", r.client.Mkdir("/混合卷/mixrw/no"))

	// 3. All roots closed locally ("--"): no top-level visibility, capacityPath still reports capacity.
	d = f.apply(t, []string{"--", "--"}, rwAll)
	info = f.c.DeviceInfo(d)
	if info.Writable || len(info.Spaces) != 0 || info.Files != 0 {
		t.Fatalf("all-disabled device must report not writable with no spaces/files: %+v", info)
	}
	r, err = d.root()
	must(t, err)
	if list, e := r.client.ReadDir("/"); e != nil || len(list) != 0 {
		t.Fatalf("all-disabled root listing must be empty: %+v %v", list, e)
	}
	mustFail("Stat of closed top-level dir", func() error { _, e := r.client.Stat("/全只读卷"); return e }())
	mustFail("top-level StatVFS of closed volume", func() error { _, e := r.client.StatVFS("/全只读卷"); return e }())
	for _, id := range []string{"disk-allro", "disk-mix"} {
		st, e := r.client.StatVFS(capacityPath + id)
		must(t, e)
		if st.Flag&1 == 0 || st.Blocks == 0 {
			t.Fatalf("closed volume capacityPath StatVFS must report read-only capacity for settings page: %+v", st)
		}
	}
	mustFail("Upload to closed root", d.Upload(ctx, "全只读卷/roA", "no.txt", 1, strings.NewReader("x")))
	mustFail("Apply mkdir at root when all closed", f.c.Apply(ctx, d, Action{Op: "mkdir", Name: "no"}))

	// 4. Trash on read-only roots: neither listed nor accessible by ID nor restorable.
	// First create a trash record on mixrw while writable.
	d = f.apply(t, []string{"rr", "rw"}, []LocalChoice{{ID: "disk-mix", Writable: true}})
	must(t, d.Upload(ctx, "混合卷/mixrw", "del.txt", 4, strings.NewReader("trsh")))
	d.Browse(ctx, "混合卷/mixrw", "")
	must(t, f.c.Apply(ctx, d, act(t, d, "混合卷/mixrw/del.txt", "trash")))
	items, err := d.Trash()
	must(t, err)
	if len(items) != 1 {
		t.Fatalf("expected one trash item on writable mixrw, got %+v", items)
	}
	tid := items[0].ID

	// Now make every exposed root read-only locally (center still grants RW).
	d = f.apply(t, []string{"rr", "rr"}, []LocalChoice{{ID: "disk-mix", Writable: true}})
	if inf := f.c.DeviceInfo(d); inf.Writable {
		t.Fatalf("DeviceInfo.Writable should be false when all active roots are local RO: %+v", inf)
	}
	if got, e := d.Trash(); e != ErrDenied || len(got) != 0 {
		t.Fatalf("RO volume leaked trash records via d.Trash(): %+v err=%v", got, e)
	}
	r, err = d.root()
	must(t, err)
	if ls, e := r.client.ReadDir("/" + trash); e != nil || len(ls) != 0 {
		t.Fatalf("RO session raw trash listing must be empty: %+v %v", ls, e)
	}
	if _, e := r.client.Stat("/" + trash + "/" + tid + "/data"); e == nil {
		t.Fatal("RO session accessed trash payload by ID")
	}
	mustFail("restore from RO root", f.c.Apply(ctx, d, Action{Op: "restore", Record: tid}))
	mustFail("SFTP Mkdir trash entry on RO session", r.client.Mkdir("/"+trash+"/"+key()))

	// chmod cannot remove directory write access from root or set a Windows ACL.
	// The policy and SFTP checks above apply on every platform.
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		return
	}
	// Filesystem-level read-only trash root (0555): existing entries remain readable, new trash creation fails.
	d = f.apply(t, []string{"rr", "rw"}, []LocalChoice{{ID: "disk-mix", Writable: true}})
	mixTrashDir := filepath.Join(mixRW, trash)
	must(t, os.Chmod(mixTrashDir, 0555))
	defer os.Chmod(mixTrashDir, 0755)
	if got, e := d.Trash(); e != nil || len(got) != 1 || got[0].ID != tid {
		t.Fatalf("read-only (0555) trash dir should still list its existing records: %+v %v", got, e)
	}
	must(t, d.Upload(ctx, "混合卷/mixrw", "another.txt", 3, strings.NewReader("abc")))
	d.Browse(ctx, "混合卷/mixrw", "")
	mustFail("trash a file into filesystem-read-only trash dir", f.c.Apply(ctx, d, act(t, d, "混合卷/mixrw/another.txt", "trash")))
	must(t, os.Chmod(mixTrashDir, 0755))
}
