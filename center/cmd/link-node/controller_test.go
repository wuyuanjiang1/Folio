package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	di "isletdrive.local/core/pkg/deviceindex"
)

func controllerDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func controllerFixture(t *testing.T, dir string, inherit bool) *nodeController {
	t.Helper()
	c, err := newNodeController(dir, inherit)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func testInventory() []di.ManagedDisk {
	return []di.ManagedDisk{{
		LocalPool: di.LocalPool{ID: "disk-one", Name: "系统卷", Path: "/", Available: true, CanWrite: true, Total: 100, Free: 50},
		System:    true, Roots: []string{"/home/storage", "/srv"}, Limits: "wr",
	}}
}

func testLimits(t *testing.T, c *nodeController, expected string) nodeStatus {
	t.Helper()
	limits, err := c.limits(context.Background(), testInventory())
	if err != nil || len(limits) != 1 || limits[0] != expected {
		t.Fatalf("limits %v, want %q, error %v", limits, expected, err)
	}
	return c.status()
}

func TestLocalPolicyRoundTripAndRevision(t *testing.T) {
	dir := controllerDir(t)
	c := controllerFixture(t, dir, false)
	s := testLimits(t, c, "--")
	roots := s.Disks[0].Roots
	if s.Online || s.Inherited || !s.Adapter || !roots[0].CanWrite || roots[1].CanWrite || roots[1].Effective != "off" {
		t.Fatal(s)
	}
	ro := nodeRule{ID: roots[1].ID, Mode: "ro"}
	rw := nodeRule{ID: roots[0].ID, Mode: "rw"}
	for _, req := range []nodeChange{
		{Revision: s.Revision},
		{Revision: s.Revision, Roots: []nodeRule{{ID: "/etc", Mode: "ro"}}},
		{Revision: s.Revision, Roots: []nodeRule{{ID: roots[0].Path, Mode: "ro"}}},
		{Revision: s.Revision, Roots: []nodeRule{rw, rw}, ConfirmWrite: true},
		{Revision: s.Revision, Roots: []nodeRule{rw}},
		{Revision: s.Revision, Roots: []nodeRule{{ID: roots[1].ID, Mode: "rw"}}, ConfirmWrite: true},
		{Revision: s.Revision, Roots: []nodeRule{{ID: rw.ID, Mode: "unexpected"}}},
	} {
		if _, err := c.apply(req); err == nil || s.Revision != c.status().Revision {
			t.Fatal("invalid request accepted or policy changed", req)
		}
	}
	change := nodeChange{Revision: s.Revision, Roots: []nodeRule{rw, ro}, ConfirmWrite: true}
	s, err := c.apply(change)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.apply(change); !errors.Is(err, di.ErrChanged) {
		t.Fatal("stale revision", err)
	}
	c = controllerFixture(t, dir, true)
	if restored := testLimits(t, c, "wr"); restored.Inherited || s.Revision != restored.Revision {
		t.Fatal("configuration replaced on restart", restored)
	}
	c.online = true
	c.selected = []di.LocalChoice{{ID: "disk-one"}}
	if r := c.status().Disks[0].Roots; r[0].Effective != "ro" || r[1].Effective != "ro" {
		t.Fatal("center ceiling", r)
	}
	c.selected[0].Writable = true
	if r := c.status().Disks[0].Roots; r[0].Effective != "rw" || r[1].Effective != "ro" {
		t.Fatal("adapter ceiling", r)
	}
	c.disks[0].Free--
	if c.status().Revision != s.Revision {
		t.Fatal("capacity invalidated revision")
	}
	yes, no := true, false
	s, err = c.apply(nodeChange{Revision: s.Revision, Paused: &yes})
	if err != nil || !s.Paused || !s.Reconfirm || s.Disks[0].Roots[0].Effective != "off" {
		t.Fatal("pause", s, err)
	}
	c = controllerFixture(t, dir, false)
	s = testLimits(t, c, "--")
	if _, err := c.apply(nodeChange{Revision: s.Revision, Paused: &no}); !errors.Is(err, di.ErrDenied) {
		t.Fatal("write resumed without confirmation", err)
	}
	if _, err := c.apply(nodeChange{Revision: s.Revision, Paused: &no, ConfirmWrite: true}); err != nil {
		t.Fatal(err)
	}
	s = testLimits(t, c, "wr")
	changed := testInventory()
	changed[0].Limits = "rr"
	changed[0].CanWrite = false
	if limits, err := c.limits(context.Background(), changed); err != nil || limits[0] != "rr" || c.status().Revision == s.Revision {
		t.Fatal("permission change not enforced", limits, err)
	}
	s = c.status()
	if _, err := c.apply(nodeChange{Revision: s.Revision, Roots: []nodeRule{}}); err != nil {
		t.Fatal(err)
	}
	testLimits(t, c, "--")
	b, err := os.ReadFile(c.file)
	if err != nil || strings.Contains(string(b), "/home/") || strings.Contains(string(b), "/srv") {
		t.Fatal("unexpected persisted path", err)
	}
	info, err := os.Stat(c.file)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("unsafe policy mode", err)
	}
}

func TestNodeMigrationFreezesApprovedRootsOnly(t *testing.T) {
	dir := controllerDir(t)
	c := controllerFixture(t, dir, true)
	s := testLimits(t, c, "--")
	if !s.Inherited || !s.Pending {
		t.Fatal("migration was not deferred")
	}
	if !errors.Is(c.authorize(context.Background(), nil), di.ErrDenied) || !c.status().Pending {
		t.Fatal("absent center response consumed migration")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if !errors.Is(c.authorize(ctx, nil), context.Canceled) || !c.status().Pending {
		t.Fatal("migration consumed on disconnect")
	}
	c = controllerFixture(t, dir, false)
	testLimits(t, c, "--")
	if !errors.Is(c.authorize(context.Background(), []di.LocalChoice{{ID: "disk-one", Writable: true}}), errReplan) {
		t.Fatal("missing migration")
	}
	c = controllerFixture(t, dir, true)
	s = testLimits(t, c, "wr")
	if s.Pending || !s.Inherited {
		t.Fatal("migration was not persisted")
	}
	disks := testInventory()
	disks[0].Roots = append(disks[0].Roots, "/media")
	disks[0].Limits = "wrw"
	if modes, err := c.limits(context.Background(), disks); err != nil || modes[0] != "---" {
		t.Fatal("grant reused for changed disk", modes, err)
	}
	c = controllerFixture(t, controllerDir(t), true)
	testLimits(t, c, "--")
	if !errors.Is(c.authorize(context.Background(), []di.LocalChoice{}), errReplan) {
		t.Fatal("empty selection should complete migration")
	}
	if s = testLimits(t, c, "--"); s.Pending {
		t.Fatal("migration kept waiting for grants")
	}
	if err := c.authorize(context.Background(), []di.LocalChoice{{ID: "disk-one", Writable: true}}); err != nil {
		t.Fatal(err)
	}
	testLimits(t, c, "--")
}

func TestConcurrentPolicyEditors(t *testing.T) {
	dir := controllerDir(t)
	c := controllerFixture(t, dir, false)
	s := testLimits(t, c, "--")
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, root := range s.Disks[0].Roots {
		go func() {
			<-start
			_, err := c.apply(nodeChange{Revision: s.Revision, Roots: []nodeRule{{ID: root.ID, Mode: "ro"}}})
			results <- err
		}()
	}
	close(start)
	first, second := <-results, <-results
	if !(first == nil && errors.Is(second, di.ErrChanged) || second == nil && errors.Is(first, di.ErrChanged)) {
		t.Fatal("race did not produce a single winner", first, second)
	}
	reloaded := controllerFixture(t, dir, false)
	if len(reloaded.policy.Roots) != 1 || reloaded.policy.Nonce != c.policy.Nonce {
		t.Fatal("incomplete or inconsistent commit")
	}
}

func TestUnavailableScopePreservedAndStateValidated(t *testing.T) {
	dir := controllerDir(t)
	c := controllerFixture(t, dir, false)
	s := testLimits(t, c, "--")
	one := nodeRule{ID: s.Disks[0].Roots[0].ID, Mode: "ro"}
	if _, err := c.apply(nodeChange{Revision: s.Revision, Roots: []nodeRule{one}}); err != nil {
		t.Fatal(err)
	}
	other := testInventory()
	other[0].ID = "disk-other"
	other[0].Name = "Other"
	_, _ = c.limits(context.Background(), other)
	s = c.status()
	two := nodeRule{ID: s.Disks[0].Roots[0].ID, Mode: "ro"}
	if _, err := c.apply(nodeChange{Revision: s.Revision, Roots: []nodeRule{two}}); err != nil {
		t.Fatal(err)
	}
	s = testLimits(t, c, "r-")
	if err := os.Chmod(c.file, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := newNodeController(dir, true); !errors.Is(err, di.ErrDenied) {
		t.Fatal("public file trusted", err)
	}
	if _, err := c.apply(nodeChange{Revision: s.Revision, Roots: []nodeRule{}}); !errors.Is(err, di.ErrChanged) {
		t.Fatal("unexpected external change overwritten", err)
	}
	if err := os.Chmod(c.file, 0600); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"{}", "null", "{", `{"version":1,"secret":"unexpected"}`} {
		if err := os.WriteFile(c.file, []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := newNodeController(dir, true); err == nil {
			t.Fatal("invalid file silently reinitialized")
		}
	}
	if err := os.Remove(c.file); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "missing"), c.file); err != nil {
		t.Fatal(err)
	}
	if _, err := newNodeController(dir, false); err == nil {
		t.Fatal("symlink trusted")
	}
}

func TestPolicyChangeCancelsHandshakeAndReconnects(t *testing.T) {
	c := controllerFixture(t, controllerDir(t), false)
	socket := filepath.Join(t.TempDir(), "adapter")
	if len(socket) >= 100 {
		// Unix sockets on macOS are limited to 104 bytes, including the
		// current user's long temporary directory and the test name.
		dir, err := os.MkdirTemp(".", "ipc-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(dir) })
		socket = filepath.Join(dir, "adapter")
	}
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go di.ServeManagedStorage(ln, func() ([]di.ManagedRoot, error) {
		return []di.ManagedRoot{{Disk: testInventory()[0]}}, nil
	})
	tcp, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer tcp.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- c.serve(ctx, di.Link{Address: tcp.Addr().String(), ID: "test", Secret: strings.Repeat("x", 64)}, socket)
	}()
	accept := func() net.Conn {
		t.Helper()
		tcp.SetDeadline(time.Now().Add(2 * time.Second))
		conn, err := tcp.Accept()
		if err != nil {
			t.Fatal(err)
		}
		return conn
	}
	// Stall TLS deliberately. Local state must still be available and the
	// paused policy must replace this attempt without waiting for timeout.
	first := accept()
	defer first.Close()
	s := c.status()
	if !s.Adapter || s.Online || len(s.Disks) != 1 {
		t.Fatal("offline inventory", s)
	}
	yes := true
	if _, err = c.apply(nodeChange{Revision: s.Revision, Paused: &yes}); err != nil {
		t.Fatal(err)
	}
	first.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := io.Copy(io.Discard, first); err != nil {
		if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
			t.Fatal("retired handshake left open")
		}
	}
	second := accept()
	defer second.Close()
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown blocked in TLS")
	}
	raw, err := json.Marshal(c.status())
	if err != nil || strings.Contains(string(raw), "secret") || strings.Contains(string(raw), "pin") || strings.Contains(string(raw), "address") {
		t.Fatal("credentials in state")
	}
}
