package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
	di "isletdrive.local/windows/internal/link"
)

// In-memory read-only SFTP filesystem backed by net.Pipe / TCP RequestServer
// so tests exercise real sftp.Client ReadAt offsets and transport drops.
type testNode struct {
	data    []byte
	modTime time.Time
	mode    fs.FileMode
}

type testFS struct {
	mu         sync.Mutex
	nodes      map[string]*testNode
	dropAfter  map[string]int64 // once total bytes read >= threshold on first connection, close TCP conn
	dropped    bool
	readOffset []int64 // non-zero starting offsets observed
	onOpen     func(string)
	beforeRead func(off int64) // optional gate invoked before serving a chunk
}

func newTestFS() *testFS {
	return &testFS{nodes: map[string]*testNode{}, dropAfter: map[string]int64{}}
}

func (t *testFS) putFile(p string, size int, mod int64, pattern byte) {
	buf := make([]byte, size)
	for i := range buf {
		buf[i] = byte(i%251) + pattern
	}
	t.mu.Lock()
	t.nodes[p] = &testNode{data: buf, modTime: time.Unix(mod, 0), mode: 0644}
	t.mu.Unlock()
}

func (t *testFS) putDir(p string) {
	t.mu.Lock()
	t.nodes[p] = &testNode{mode: fs.ModeDir | 0755, modTime: time.Unix(1700000000, 0)}
	t.mu.Unlock()
}

type fakeFileInfo struct {
	name string
	size int64
	mode fs.FileMode
	mod  time.Time
}

func (f fakeFileInfo) Name() string       { return f.name }
func (f fakeFileInfo) Size() int64        { return f.size }
func (f fakeFileInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeFileInfo) ModTime() time.Time { return f.mod }
func (f fakeFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeFileInfo) Sys() any           { return nil }

type fileListAt []os.FileInfo

func (l fileListAt) ListAt(dst []os.FileInfo, off int64) (int, error) {
	if off < 0 || int(off) >= len(l) {
		return 0, io.EOF
	}
	n := copy(dst, l[off:])
	if n < len(dst) {
		return n, io.EOF
	}
	return n, nil
}

func (t *testFS) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	p := path.Clean(req.Filepath)
	n, ok := t.nodes[p]
	if !ok {
		return nil, &sftp.StatusError{Code: 2}
	}
	if req.Method == "Stat" || req.Method == "Lstat" {
		return fileListAt{fakeFileInfo{name: path.Base(p), size: int64(len(n.data)), mode: n.mode, mod: n.modTime}}, nil
	}
	var out fileListAt
	for k, v := range t.nodes {
		if k != p && path.Dir(k) == p {
			out = append(out, fakeFileInfo{name: path.Base(k), size: int64(len(v.data)), mode: v.mode, mod: v.modTime})
		}
	}
	return out, nil
}

func (t *testFS) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	p := path.Clean(req.Filepath)
	if t.onOpen != nil {
		t.onOpen(p)
	}
	t.mu.Lock()
	n, ok := t.nodes[p]
	t.mu.Unlock()
	if !ok {
		return nil, &sftp.StatusError{Code: 2}
	}
	if n.mode&fs.ModeSymlink != 0 {
		return nil, &sftp.StatusError{Code: 3}
	}
	return &pathReader{r: &testReaderAt{fsys: t, data: n.data, path: p}, path: p}, nil
}

type pathReader struct {
	r    *testReaderAt
	path string
}

func (p *pathReader) ReadAt(buf []byte, off int64) (int, error) {
	return p.r.ReadAt(buf, off)
}

type testReaderAt struct {
	fsys *testFS
	path string
	data []byte
	mu   sync.Mutex
}

func (r *testReaderAt) ReadAt(buf []byte, off int64) (int, error) {
	if off >= int64(len(r.data)) {
		return 0, io.EOF
	}
	n := len(buf)
	if int64(n) > int64(len(r.data))-off {
		n = int(int64(len(r.data)) - off)
	}
	r.fsys.mu.Lock()
	beforeRead := r.fsys.beforeRead
	r.fsys.mu.Unlock()
	if beforeRead != nil {
		beforeRead(off)
	}
	time.Sleep(1 * time.Millisecond) // keep transfers observable to pause/cancel
	copy(buf[:n], r.data[off:off+int64(n)])
	return n, nil
}

func (t *testFS) Filewrite(*sftp.Request) (io.WriterAt, error) { return nil, os.ErrPermission }
func (t *testFS) Filecmd(*sftp.Request) error                  { return os.ErrPermission }

func (t *testFS) offsets() []int64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]int64(nil), t.readOffset...)
}

// trackedConn wraps server net.Conn to cut connection mid-transfer once threshold is reached.
type cutConn struct {
	net.Conn
}

type harnessSFTP struct {
	ln net.Listener
}

func startTestSFTP(t *testing.T, fsys *testFS) (*harnessSFTP, func(context.Context, localPairKey) (queueExplorer, error)) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h := &harnessSFTP{ln: ln}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				// Wrap fsys for this connection to observe offset and trigger connection cut.
				f := &connFS{parent: fsys, conn: c}
				s := sftp.NewRequestServer(c, sftp.Handlers{FileGet: f, FileList: f, FilePut: f, FileCmd: f})
				_ = s.Serve()
				_ = s.Close()
			}(conn)
		}
	}()
	openFn := func(ctx context.Context, _ localPairKey) (queueExplorer, error) {
		d := net.Dialer{Timeout: 3 * time.Second}
		conn, err := d.DialContext(ctx, "tcp", ln.Addr().String())
		if err != nil {
			return nil, err
		}
		client, err := sftp.NewClientPipe(conn, conn)
		if err != nil {
			_ = conn.Close()
			return nil, err
		}
		return client, nil
	}
	return h, openFn
}

type connFS struct {
	parent *testFS
	conn   net.Conn
	mu     sync.Mutex
	sent   int64
}

func (c *connFS) Filelist(r *sftp.Request) (sftp.ListerAt, error) { return c.parent.Filelist(r) }
func (c *connFS) Filewrite(r *sftp.Request) (io.WriterAt, error)  { return nil, os.ErrPermission }
func (c *connFS) Filecmd(r *sftp.Request) error                   { return os.ErrPermission }

func (c *connFS) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	ra, err := c.parent.Fileread(r)
	if err != nil {
		return nil, err
	}
	return &connReaderAt{owner: c, ra: ra}, nil
}

type connReaderAt struct {
	owner *connFS
	ra    io.ReaderAt
}

func (r *connReaderAt) ReadAt(buf []byte, off int64) (int, error) {
	if off > 0 {
		r.owner.parent.mu.Lock()
		r.owner.parent.readOffset = append(r.owner.parent.readOffset, off)
		r.owner.parent.mu.Unlock()
	}
	n, err := r.ra.ReadAt(buf, off)
	c := r.owner
	if n > 0 {
		c.mu.Lock()
		c.sent += int64(n)
		sent := c.sent
		c.mu.Unlock()

		c.parent.mu.Lock()
		thr := c.parent.dropAfter[r.pathOf()]
		already := c.parent.dropped
		if thr > 0 && sent >= thr && !already {
			c.parent.dropped = true
			c.parent.mu.Unlock()
			_ = c.conn.Close() // abrupt TCP close like real network drop
		} else {
			c.parent.mu.Unlock()
		}
	}
	return n, err
}

func (r *connReaderAt) pathOf() string {
	if rp, ok := r.ra.(*pathReader); ok {
		return rp.path
	}
	return ""
}

func makeTempDir(t *testing.T, prefix string) string {
	t.Helper()
	// Prefer an ordinary non-protected test root (macOS /var /private are protected).
	base := os.Getenv("LOCALQUEUE_TEST_ROOT")
	if base == "" {
		base = os.TempDir()
	}
	if err := os.MkdirAll(base, 0755); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(base, prefix+"-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func newTestQueue(t *testing.T, fsys *testFS, key localPairKey) (*localQueue, string, string, *atomic.Int32) {
	t.Helper()
	stateDir := makeTempDir(t, "lqstate")
	destDir := makeTempDir(t, "lqdest")
	_, baseOpen := startTestSFTP(t, fsys)
	calls := &atomic.Int32{}
	q := newLocalQueue(stateDir, filepath.Join(stateDir, "app"), func() []string { return nil }, func(ctx context.Context, k localPairKey) (queueExplorer, error) {
		calls.Add(1)
		return baseOpen(ctx, k)
	}, func() localPairKey { return key }, func(temp, to string) error {
		// Same semantics as di.PublishDownload: atomic no-replace on same directory.
		return publishNoReplaceTest(temp, to)
	})
	t.Cleanup(q.close)
	return q, stateDir, destDir, calls
}

func publishNoReplaceTest(temp, to string) error {
	if filepath.Dir(temp) != filepath.Dir(to) {
		return errors.New("cross directory")
	}
	if err := os.Link(temp, to); err != nil {
		return err
	}
	return os.Remove(temp)
}

func testKey() localPairKey {
	return localPairKey{ID: "dev-1", Pin: "pin-abc", Secret: strings.Repeat("a", 64), Address: "127.0.0.1:1"}
}

func queueTasks(t *testing.T, q *localQueue, key localPairKey) []localTaskView {
	t.Helper()
	res, err := q.action(`{"op":"tasks"}`, key)
	if err != nil {
		t.Fatalf("tasks action: %v", err)
	}
	return res.(map[string]any)["tasks"].([]localTaskView)
}

func controlTask(t *testing.T, q *localQueue, key localPairKey, id, action string) error {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"op": "control", "id": id, "action": action})
	_, err := q.action(string(body), key)
	return err
}

func waitBatchState(t *testing.T, q *localQueue, key localPairKey, id string, want ...string) localTaskView {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		for _, v := range queueTasks(t, q, key) {
			if v.ID != id {
				continue
			}
			for _, w := range want {
				if v.State == w {
					return v
				}
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timeout waiting for %v; current=%+v", want, queueTasks(t, q, key))
	return localTaskView{}
}

func TestLocalQueueBatchFolderCollisionAndProtectedPaths(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	fsys.putDir("/NAS/资料")
	fsys.putDir("/NAS/资料/子目录")
	fsys.putDir("/NAS/资料/.hidden")
	fsys.putFile("/NAS/报告.txt", 4096, 1700000100, 1)
	fsys.putFile("/NAS/资料/子目录/a.txt", 5000, 1700000101, 2)
	fsys.putFile("/NAS/资料/子目录/b.bin", 70000, 1700000102, 3)
	fsys.putFile("/NAS/资料/已有.txt", 2048, 1700000103, 4)
	fsys.putFile("/NAS/资料/.secret", 10, 1700000104, 5)
	fsys.putFile("/NAS/资料/desktop.ini", 10, 1700000105, 6)
	fsys.mu.Lock()
	fsys.nodes["/NAS/资料/链接"] = &testNode{mode: fs.ModeSymlink, modTime: time.Unix(1, 0), data: []byte("x")}
	fsys.mu.Unlock()

	key := testKey()
	q, _, dest, _ := newTestQueue(t, fsys, key)

	existing := []byte("USER IMPORTANT DATA - DO NOT OVERWRITE")
	if err := os.WriteFile(filepath.Join(dest, "已有.txt"), existing, 0600); err != nil {
		t.Fatal(err)
	}

	items := []localDownloadItem{
		{Path: "NAS/报告.txt", Size: 4096, Modified: 1700000100},
		{Path: "NAS/资料", Dir: true},
	}
	if err := q.submit(key, items, dest); err != nil {
		t.Fatalf("submit: %v", err)
	}
	// Duplicate submit of identical non-terminal batch is deduplicated.
	if err := q.submit(key, items, dest); err != nil {
		t.Fatalf("dup submit: %v", err)
	}

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		tasks := queueTasks(t, q, key)
		if len(tasks) != 2 {
			t.Fatalf("expected 2 deduplicated batches, got %d", len(tasks))
		}
		allDone := true
		for _, tv := range tasks {
			if tv.State != "done" {
				allDone = false
			}
			if strings.Contains(tv.Target, string(filepath.Separator)) || strings.HasPrefix(tv.Target, "/") {
				t.Fatalf("Target leaked local path: %s", tv.Target)
			}
		}
		if allDone {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	for _, tv := range queueTasks(t, q, key) {
		if tv.State != "done" {
			t.Fatalf("batch not done: %+v", tv)
		}
	}

	gotExisting, _ := os.ReadFile(filepath.Join(dest, "已有.txt"))
	if !bytes.Equal(gotExisting, existing) {
		t.Fatal("existing file was overwritten!")
	}
	// 已有.txt existed inside dest, so folder item containing 资料/已有.txt had 已有.txt conflict ->
	// uniqueLocalRel checks root for 资料/已有.txt (not root/已有.txt), so 资料/已有.txt is distinct
	// from root/已有.txt. Let's verify both are intact and folder's 已有.txt came from remote.
	rootExisting, err := os.ReadFile(filepath.Join(dest, "资料", "已有.txt"))
	if err != nil || len(rootExisting) != 2048 {
		t.Fatalf("folder's 已有.txt mismatch: %v", err)
	}
	b, err := os.ReadFile(filepath.Join(dest, "报告.txt"))
	if err != nil || len(b) != 4096 || b[0] != 1 {
		t.Fatalf("single file mismatch: err=%v len=%d", err, len(b))
	}
	b, err = os.ReadFile(filepath.Join(dest, "资料", "子目录", "a.txt"))
	if err != nil || len(b) != 5000 {
		t.Fatalf("folder subfile a mismatch: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, "资料", "子目录", "b.bin")); err != nil {
		t.Fatalf("b.bin missing: %v", err)
	}
	for _, forbidden := range []string{".secret", "desktop.ini", "链接", ".hidden"} {
		if _, err := os.Lstat(filepath.Join(dest, "资料", forbidden)); !os.IsNotExist(err) {
			t.Fatalf("protected/hidden/symlink entry created: %s", forbidden)
		}
	}
	// Force name collision on second download of same single file after done -> 报告 (1).txt, never overwrite.
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/报告.txt", Size: 4096, Modified: 1700000100}}, dest); err != nil {
		t.Fatalf("second submit: %v", err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		tasks := queueTasks(t, q, key)
		if len(tasks) == 3 && tasks[0].State == "done" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	b2, err := os.ReadFile(filepath.Join(dest, "报告 (1).txt"))
	if err != nil || len(b2) != 4096 {
		t.Fatalf("collision (1) copy missing: %v", err)
	}

	for _, bad := range []string{
		`{"op":"localQueue","Destination":"/tmp"}`,
		`{"op":"fileSave","Destination":"/tmp/x"}`,
		`{"op":"tasks","Destination":"/tmp"}`,
		`{"op":"control","id":"x","action":"pause","Path":"/tmp"}`,
		`{"op":"control","id":"x","action":"explode"}`,
	} {
		if _, err := q.action(bad, key); err == nil {
			t.Fatalf("unexpectedly accepted localTasks payload: %s", bad)
		}
	}
}

// Some compatibility layers report success without creating a link. In
// that case a missing path would exercise offline recovery instead.
func requireQueueSymlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("cannot set up symlink test: %v", err)
	}
	info, err := os.Lstat(link)
	if err != nil {
		t.Fatalf("cannot inspect symlink after creation: %v", err)
	}
	if info.Mode()&fs.ModeSymlink == 0 {
		t.Fatalf("expected a symlink in test setup, got mode %v", info.Mode())
	}
}

func TestLocalQueueRejectsUnsafeDestinationAndTraversal(t *testing.T) {
	fsys := newTestFS()
	fsys.putFile("/NAS/ok.txt", 100, 1700000001, 1)
	key := testKey()
	q, stateDir, dest, _ := newTestQueue(t, fsys, key)

	realDir := makeTempDir(t, "lqreal")
	linkDir := filepath.Join(realDir, "link")
	requireQueueSymlink(t, dest, linkDir)
	for _, badDest := range []string{
		"", "relative/path", linkDir, filepath.Join(linkDir, "sub"), stateDir, "/",
	} {
		if err := q.submit(key, []localDownloadItem{{Path: "NAS/ok.txt", Size: 100, Modified: 1700000001}}, badDest); err == nil {
			t.Fatalf("expected unsafe destination rejected: %q", badDest)
		}
	}
	for _, badItem := range []string{
		"../NAS/ok.txt", "/NAS/ok.txt", "NAS/../ok.txt", "NAS/.ssh/key", "NAS//ok.txt",
		"NAS/./ok.txt", "NAS\\ok.txt", "NAS/C:/x", ".hidden/ok.txt", "NAS/.hidden/x",
	} {
		if err := q.submit(key, []localDownloadItem{{Path: badItem, Size: 100, Modified: 1700000001}}, dest); err == nil {
			t.Fatalf("expected traversal path rejected: %q", badItem)
		}
	}
	if err := q.submit(localPairKey{}, []localDownloadItem{{Path: "NAS/ok.txt", Size: 100, Modified: 1700000001}}, dest); err == nil {
		t.Fatal("unpaired submission accepted")
	}
}

func TestLocalQueuePauseResumeAndSourceChange(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	size := 3 * 1024 * 1024
	fsys.putFile("/NAS/big.bin", size, 1700000200, 7)

	key := testKey()
	q, _, dest, _ := newTestQueue(t, fsys, key)
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/big.bin", Size: int64(size), Modified: 1700000200}}, dest); err != nil {
		t.Fatal(err)
	}
	id := queueTasks(t, q, key)[0].ID

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		v := queueTasks(t, q, key)[0]
		if v.Bytes > 150*1024 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := controlTask(t, q, key, id, "pause"); err != nil {
		t.Fatalf("pause: %v", err)
	}
	pv := waitBatchState(t, q, key, id, "paused")
	pausedBytes := pv.Bytes
	time.Sleep(150 * time.Millisecond)
	if after := queueTasks(t, q, key)[0].Bytes; after != pausedBytes {
		t.Fatalf("bytes advanced while paused: %d -> %d", pausedBytes, after)
	}

	if err := controlTask(t, q, key, id, "resume"); err != nil {
		t.Fatalf("resume: %v", err)
	}
	done := waitBatchState(t, q, key, id, "done")
	if done.Bytes != int64(size) {
		t.Fatalf("done bytes=%d want %d", done.Bytes, size)
	}
	got, err := os.ReadFile(filepath.Join(dest, "big.bin"))
	if err != nil || !bytes.Equal(got, fsys.nodes["/NAS/big.bin"].data) {
		t.Fatal("resumed content differs from source")
	}

	// Source changes identity (mtime/size) mid-transfer -> fails, no partial published.
	fsys.putFile("/NAS/changed.bin", 32*1024*1024, 1700000300, 11) // 32 MiB slow enough to mutate mid-read
	q2, _, dest2, _ := newTestQueue(t, fsys, key)
	if err := q2.submit(key, []localDownloadItem{{Path: "NAS/changed.bin", Size: 32 * 1024 * 1024, Modified: 1700000300}}, dest2); err != nil {
		t.Fatal(err)
	}
	tid := queueTasks(t, q2, key)[0].ID
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if queueTasks(t, q2, key)[0].Bytes > 512*1024 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	fsys.mu.Lock()
	fsys.nodes["/NAS/changed.bin"] = &testNode{data: make([]byte, 32*1024*1024), modTime: time.Unix(1700000999, 0), mode: 0644}
	fsys.mu.Unlock()
	fv := waitBatchState(t, q2, key, tid, "failed", "done")
	if fv.State != "failed" {
		t.Fatal("expected changed source to fail")
	}
	if _, err := os.Lstat(filepath.Join(dest2, "changed.bin")); !os.IsNotExist(err) {
		t.Fatal("changed-source partial published to target")
	}
}

func TestLocalQueueDisconnectOffsetResumeAndRestartPersistence(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	size := 4 * 1024 * 1024
	fsys.putFile("/NAS/resume.bin", size, 1700000400, 23)
	fsys.mu.Lock()
	fsys.dropAfter["/NAS/resume.bin"] = 384 * 1024
	fsys.mu.Unlock()

	key := testKey()
	q, _, dest, openCalls := newTestQueue(t, fsys, key)
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/resume.bin", Size: int64(size), Modified: 1700000400}}, dest); err != nil {
		t.Fatal(err)
	}
	id := queueTasks(t, q, key)[0].ID
	done := waitBatchState(t, q, key, id, "done")
	if done.Bytes != int64(size) {
		t.Fatalf("bytes=%d", done.Bytes)
	}
	if openCalls.Load() < 2 {
		t.Fatalf("expected reconnect after drop, openCalls=%d", openCalls.Load())
	}
	got, err := os.ReadFile(filepath.Join(dest, "resume.bin"))
	if err != nil || !bytes.Equal(got, fsys.nodes["/NAS/resume.bin"].data) {
		t.Fatal("resumed-after-disconnect content mismatch")
	}
	offsets := fsys.offsets()
	foundResume := false
	for _, off := range offsets {
		if off > 0 {
			foundResume = true
		}
	}
	if !foundResume {
		t.Fatalf("no non-zero ReadAt offset observed: %v", offsets)
	}

	// Restart persistence test.
	stateDir := makeTempDir(t, "lqst2")
	destDir := makeTempDir(t, "lqdest2")
	_, openFn := startTestSFTP(t, fsys)
	fsys.putFile("/NAS/persist.bin", 1024*1024, 1700000500, 41)
	publish := func(temp, to string) error { return publishNoReplaceTest(temp, to) }

	// Write a partial part + manifest manually then let new queue restore & resume.
	bID := strings.Repeat("a", 32)
	loc := "persist.bin"
	pb := &localBatch{ID: bID, DestRoot: destDir}
	f, partName, err := pb.createPartFile(loc)
	if err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	part := filepath.Join(destDir, partName)
	partial := make([]byte, 300*1024)
	for i := range partial {
		partial[i] = byte(i%251) + 41
	}
	if err := os.WriteFile(part, partial, 0600); err != nil {
		t.Fatal(err)
	}
	manifest := []localBatchDisk{{
		ID: bID, Name: "persist.bin", Source: "NAS/persist.bin", DestRoot: destDir, PairHash: pairDigest(key),
		Created: time.Now(), State: "running", Dir: false,
		Items: []localFileSpec{{RemoteRel: "", LocalRel: loc, Part: partName, Size: 1024 * 1024, Modified: 1700000500}},
		Total: 1024 * 1024,
	}}
	blob, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(stateDir, "local-queue.json"), blob, 0600); err != nil {
		t.Fatal(err)
	}

	q2 := newLocalQueue(stateDir, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publish)
	defer q2.close()
	// An interrupted running task resumes automatically from its recorded part.
	q2.restore()
	v := waitBatchState(t, q2, key, bID, "done")
	if v.Bytes != 1024*1024 {
		t.Fatalf("restart resume bytes=%d", v.Bytes)
	}
	b, err := os.ReadFile(filepath.Join(destDir, "persist.bin"))
	if err != nil || len(b) != 1024*1024 || b[123] != byte(123+41) || !bytes.Equal(b[:300*1024], partial) {
		t.Fatal("restart resumed file corrupted")
	}
}

func TestLocalQueueCancelPairChangeAndCompletedPreserved(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	fsys.putDir("/NAS/包")
	fsys.putFile("/NAS/包/first.txt", 64*1024, 1700000600, 1)
	fsys.putFile("/NAS/包/second.bin", 6*1024*1024, 1700000601, 2)

	key := testKey()
	q, _, dest, _ := newTestQueue(t, fsys, key)
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/包", Dir: true}}, dest); err != nil {
		t.Fatal(err)
	}
	id := queueTasks(t, q, key)[0].ID

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		v := queueTasks(t, q, key)[0]
		if v.Completed >= 1 && v.Bytes > int64(v.Completed)*64*1024+200*1024 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := controlTask(t, q, key, id, "cancel"); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	cv := waitBatchState(t, q, key, id, "canceled")
	_ = cv
	time.Sleep(250 * time.Millisecond)
	if b, err := os.ReadFile(filepath.Join(dest, "包", "first.txt")); err != nil || len(b) != 64*1024 {
		t.Fatalf("completed file missing after cancel: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dest, "包", "second.bin")); !os.IsNotExist(err) {
		t.Fatal("canceled partial file was published")
	}
	if err := controlTask(t, q, key, id, "dismiss"); err != nil {
		t.Fatalf("dismiss: %v", err)
	}
	if len(queueTasks(t, q, key)) != 0 {
		t.Fatal("dismissed task still listed")
	}

	// Old pairing persisted tasks never dial under a different pairing.
	stateDir2 := makeTempDir(t, "lqpairs")
	destDir := makeTempDir(t, "lqpaird")
	manifest := []localBatchDisk{{
		ID: strings.Repeat("b", 32), Name: "x.bin", Source: "NAS/x.bin", DestRoot: destDir, PairHash: pairDigest(key),
		Created: time.Now(), State: "paused",
		Items: []localFileSpec{{RemoteRel: "", LocalRel: "x.bin", Size: 100, Modified: 1}}, Total: 100,
	}}
	blob, _ := json.Marshal(manifest)
	_ = os.WriteFile(filepath.Join(stateDir2, "local-queue.json"), blob, 0600)
	newKey := localPairKey{ID: "dev-2", Pin: "other-pin", Secret: strings.Repeat("b", 64), Address: "127.0.0.1:2"}
	var dials atomic.Int32
	_, openFn := startTestSFTP(t, fsys)
	q3 := newLocalQueue(stateDir2, "", func() []string { return nil }, func(ctx context.Context, k localPairKey) (queueExplorer, error) {
		dials.Add(1)
		return openFn(ctx, k)
	}, func() localPairKey { return newKey }, func(temp, to string) error { return os.Rename(temp, to) })
	defer q3.close()
	q3.restore()
	time.Sleep(150 * time.Millisecond)
	if dials.Load() != 0 {
		t.Fatalf("old pairing task dialed remote under new pairing: %d", dials.Load())
	}
	// Pairing changed on live queue -> active tasks canceled immediately.
	q4, _, dest4, _ := newTestQueue(t, fsys, key)
	fsys.putFile("/NAS/slow.bin", 3*1024*1024, 1700000700, 8)
	if err := q4.submit(key, []localDownloadItem{{Path: "NAS/slow.bin", Size: 3 * 1024 * 1024, Modified: 1700000700}}, dest4); err != nil {
		t.Fatal(err)
	}
	q4.onPairChanged(newKey)
	v := waitBatchState(t, q4, key, queueTasks(t, q4, key)[0].ID, "canceled")
	if v.State != "canceled" {
		t.Fatalf("expected canceled after pair change, got %s", v.State)
	}
}

func TestManagerLocalTaskActionsAndPairBinding(t *testing.T) {
	fsys := newTestFS()
	fsys.putFile("/NAS/hello.txt", 2048, 1700000800, 3)
	key := testKey()
	mdir := makeTempDir(t, "lqmgrs")
	m := &manager{dir: mdir, location: filepath.Join(mdir, "shares.json"), status: "paused", exe: filepath.Join(makeTempDir(t, "lqmexe"), "islet-storage")}
	m.enableLocalDesktopForTest()
	m.cfg.Link = di.Link{ID: key.ID, Pin: key.Pin, Secret: key.Secret, Address: key.Address}
	_, openFn := startTestSFTP(t, fsys)
	m.localQ = newLocalQueue(m.dir, filepath.Dir(m.exe), func() []string { return nil }, openFn, func() localPairKey {
		m.Lock()
		defer m.Unlock()
		return localPairKeyFromLink(m.cfg.Link)
	}, publishNoReplaceTest)
	defer m.localQ.close()

	dest := makeTempDir(t, "lqmgdest")
	if _, err := m.action(request{Op: "localQueue", Items: []localDownloadItem{{Path: "NAS/hello.txt", Size: 2048, Modified: 1700000800}}, Destination: dest}); err != nil {
		t.Fatalf("localQueue op: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	var blob []byte
	for time.Now().Before(deadline) {
		data, err := m.action(request{Op: "localTasks", Code: `{"op":"tasks"}`})
		if err != nil {
			t.Fatal(err)
		}
		blob, _ = json.Marshal(data)
		if strings.Contains(string(blob), `"state":"done"`) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !strings.Contains(string(blob), `"state":"done"`) {
		t.Fatalf("manager localTasks not done: %s", blob)
	}
	if _, err := os.Stat(filepath.Join(dest, "hello.txt")); err != nil {
		t.Fatal(err)
	}
	// Re-saving same Link does not cancel tasks; changing Link triggers pair cancellation hook.
	if err := m.save(m.cfg); err != nil {
		t.Fatal(err)
	}
	otherCfg := m.cfg
	otherCfg.Link.ID = "different-device"
	if err := m.save(otherCfg); err != nil {
		t.Fatal(err)
	}
	m.closeLocalQueue()
	_ = context.Background()
}

func TestLocalQueuePersistUnderManagerLockNoDeadlock(t *testing.T) {
	fsys := newTestFS()
	fsys.putFile("/NAS/m.txt", 1024, 1700000920, 1)
	_, openFn := startTestSFTP(t, fsys)
	m := &manager{dir: makeTempDir(t, "lqmdst"), exe: "/tmp/app/worker", location: filepath.Join(makeTempDir(t, "lqmcfg"), "shares.json"), status: "paused"}
	m.enableLocalDesktopForTest()
	key := testKey()
	m.cfg.Link = di.Link{ID: key.ID, Pin: key.Pin, Secret: key.Secret, Address: key.Address}

	q := newLocalQueue(m.dir, filepath.Dir(m.exe), func() []string { return nil }, openFn, func() localPairKey {
		m.Lock()
		defer m.Unlock()
		return localPairKeyFromLink(m.cfg.Link)
	}, publishNoReplaceTest)
	m.localQ = q
	defer q.close()

	doneCh := make(chan error, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				doneCh <- fmt.Errorf("panic: %v", r)
			}
		}()
		m.Lock()
		// Simulate main.go pipe setup AFTER fix: main.go must not call under lock.
		m.Unlock()
		// Real m.save path: holds m.Lock and calls noteLocalQueueSaved.
		if err := m.save(m.cfg); err != nil {
			doneCh <- err
			return
		}
		otherCfg := m.cfg
		otherCfg.Link.ID = "changed-device"
		if err := m.save(otherCfg); err != nil {
			doneCh <- err
			return
		}
		_, err := m.action(request{Op: "localTasks", Code: `{"op":"tasks"}`})
		doneCh <- err
	}()
	select {
	case err := <-doneCh:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock detected in manager lock interaction")
	}
}

func TestLocalQueuePersistenceNoSecretsOldPairDroppedAndSafeRestore(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	fsys.putFile("/NAS/keep.txt", 64*1024, 1700000900, 5)
	key := testKey()
	stateDir := makeTempDir(t, "lqsecst")
	destDir := makeTempDir(t, "lqsecd")

	// 1) Legacy plaintext record with Secret/Pin/Address must be discarded and rewritten without secrets.
	legacySecret := strings.Repeat("s", 64)
	legacyPin := strings.Repeat("p", 43)
	legacyAddr := "10.9.8.7:443"
	// Encode the original shape, including native Windows paths. localPairKey
	// itself omits the old credential fields when marshaled.
	legacyRaw, err := json.Marshal([]map[string]any{{
		"id": strings.Repeat("c", 32), "name": "old", "source": "NAS/keep.txt", "destRoot": destDir,
		"key":   map[string]string{"ID": key.ID, "Pin": legacyPin, "Secret": legacySecret, "Address": legacyAddr},
		"state": "paused", "items": []map[string]any{{"rel": "", "localRel": "old.txt", "size": 10}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	queueFile := filepath.Join(stateDir, "local-queue.json")
	if err := os.WriteFile(queueFile, legacyRaw, 0600); err != nil {
		t.Fatal(err)
	}

	_, openFn := startTestSFTP(t, fsys)
	q := newLocalQueue(stateDir, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publishNoReplaceTest)
	defer q.close()
	readQueue := func() []byte {
		t.Helper()
		raw, err := os.ReadFile(queueFile)
		if err != nil {
			t.Fatal(err)
		}
		if !json.Valid(raw) {
			t.Fatal("invalid persisted queue JSON")
		}
		return raw
	}
	got := readQueue()
	for _, secretPart := range []string{key.Secret, legacySecret, legacyPin, legacyAddr} {
		if strings.Contains(string(got), secretPart) {
			t.Fatalf("plaintext secret/pin/address persisted on disk: found %s", secretPart[:8])
		}
	}
	if len(queueTasks(t, q, key)) != 0 {
		t.Fatal("legacy plaintext record was loaded instead of dropped")
	}

	// 2) Valid current-pair persisted task stores only digest and survives reload; old-pair task is never loaded/displayed.
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/keep.txt", Size: 64 * 1024, Modified: 1700000900}}, destDir); err != nil {
		t.Fatal(err)
	}
	q.restore()
	id := queueTasks(t, q, key)[0].ID
	waitBatchState(t, q, key, id, "done")
	q.close()
	persistedRaw := readQueue()
	if strings.Contains(string(persistedRaw), key.Secret) || strings.Contains(string(persistedRaw), key.Pin) || strings.Contains(string(persistedRaw), key.Address) {
		t.Fatalf("persisted JSON contains secret/pin/address: %s", persistedRaw)
	}
	if !strings.Contains(string(persistedRaw), `"pairHash":"`+pairDigest(key)+`"`) {
		t.Fatalf("expected pairHash digest in persisted JSON: %s", persistedRaw)
	}

	// Mix in another pairing's record: must not be loaded or displayed at all.
	var items []map[string]any
	if err := json.Unmarshal(persistedRaw, &items); err != nil {
		t.Fatal(err)
	}
	otherKey := localPairKey{ID: "other-dev", Pin: "other-pin", Secret: strings.Repeat("z", 64), Address: "10.0.0.2:1234"}
	foreign := map[string]any{
		"id": strings.Repeat("d", 32), "name": "foreign-secret-name", "source": "NAS/keep.txt", "destRoot": destDir,
		"pairHash": pairDigest(otherKey), "created": time.Now(), "state": "paused", "dir": false,
		"items": []map[string]any{{"rel": "", "localRel": "foreign.txt", "size": 10}}, "total": 10,
	}
	items = append(items, foreign)
	mixed, err := json.Marshal(items)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(queueFile, mixed, 0600); err != nil {
		t.Fatal(err)
	}

	q2 := newLocalQueue(stateDir, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publishNoReplaceTest)
	defer q2.close()
	restored := queueTasks(t, q2, key)
	if len(restored) != 1 || restored[0].ID != id {
		t.Fatal("current pairing task missing after reload")
	}
	for _, tv := range restored {
		if tv.ID == strings.Repeat("d", 32) || tv.Name == "foreign-secret-name" {
			t.Fatalf("foreign pairing task displayed: %+v", tv)
		}
	}
	rewritten := readQueue()
	if strings.Contains(string(rewritten), pairDigest(otherKey)) || strings.Contains(string(rewritten), "foreign-secret-name") {
		t.Fatal("foreign pairing record was not purged from disk")
	}
}

func TestLocalQueueLoadPersistedRejectsTraversalSymlinkAndPartLink(t *testing.T) {
	fsys := newTestFS()
	fsys.putFile("/NAS/a.txt", 128, 1700000910, 1)
	key := testKey()
	stateDir := makeTempDir(t, "lqsafest")
	destDir := makeTempDir(t, "lqsafed")
	_, openFn := startTestSFTP(t, fsys)

	outsideDir := makeTempDir(t, "lqsafeevidence")
	canary := filepath.Join(outsideDir, "canary.txt")
	if err := os.WriteFile(canary, []byte("SAFE"), 0600); err != nil {
		t.Fatal(err)
	}
	linkedDest := filepath.Join(makeTempDir(t, "lqsafelnk"), "lnk")
	requireQueueSymlink(t, destDir, linkedDest)

	baseRec := func(id string) localBatchDisk {
		return localBatchDisk{
			ID: id, Name: "a.txt", Source: "NAS/a.txt", DestRoot: destDir, PairHash: pairDigest(key),
			Created: time.Now(), State: "paused",
			Items: []localFileSpec{{RemoteRel: "", LocalRel: "sub/a.txt", Size: 128, Modified: 1700000910}}, Total: 128,
		}
	}

	cases := []struct {
		name string
		mut  func(*localBatchDisk)
	}{
		{"bad id", func(d *localBatchDisk) { d.ID = "../evil" }},
		{"non hex id", func(d *localBatchDisk) { d.ID = strings.Repeat("Z", 32) }},
		{"traversal localRel", func(d *localBatchDisk) { d.Items[0].LocalRel = "../../escape.txt" }},
		{"absolute localRel", func(d *localBatchDisk) { d.Items[0].LocalRel = "/tmp/evil.txt" }},
		{"dotdot localRel", func(d *localBatchDisk) { d.Items[0].LocalRel = "sub/../a.txt" }},
		{"protected localRel", func(d *localBatchDisk) { d.Items[0].LocalRel = ".ssh/id_rsa" }},
		{"traversal remoteRel", func(d *localBatchDisk) { d.Items[0].RemoteRel = "../secret" }},
		{"protected source", func(d *localBatchDisk) { d.Source = "NAS/.ssh" }},
		{"symlink destRoot", func(d *localBatchDisk) { d.DestRoot = linkedDest }},
		{"negative size", func(d *localBatchDisk) { d.Items[0].Size = -5 }},
	}
	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sd := makeTempDir(t, "lqcase")
			rec := baseRec(fmt.Sprintf("%032x", i+1))
			tc.mut(&rec)
			blob, _ := json.Marshal([]localBatchDisk{rec})
			_ = os.WriteFile(filepath.Join(sd, "local-queue.json"), blob, 0600)
			q := newLocalQueue(sd, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publishNoReplaceTest)
			defer q.close()
			if n := len(queueTasks(t, q, key)); n != 0 {
				t.Fatalf("unsafe persisted record accepted: %s (%+v)", tc.name, queueTasks(t, q, key))
			}
		})
	}

	// Malicious fixed .tmp symlink at old predictable path must never be followed or modified.
	requireQueueSymlink(t, canary, filepath.Join(stateDir, "local-queue.json.tmp"))

	// Pre-planted symlink inside batch private partDir pointing to canary must NOT be written through.
	rec := baseRec(strings.Repeat("1", 32))
	rec.Items[0].LocalRel = "a.txt"
	blob, _ := json.Marshal([]localBatchDisk{rec})
	_ = os.WriteFile(filepath.Join(stateDir, "local-queue.json"), blob, 0600)
	partName := ".islet-part-0123456789abcdef.part"
	rec.Items[0].Part = partName
	blob, _ = json.Marshal([]localBatchDisk{rec})
	_ = os.WriteFile(filepath.Join(stateDir, "local-queue.json"), blob, 0600)
	requireQueueSymlink(t, canary, filepath.Join(destDir, partName))

	q := newLocalQueue(stateDir, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publishNoReplaceTest)
	defer q.close()
	q.restore()
	// Reconcile/load already refused or skipped symlink part; run restore + explicit control resume
	// and verify canary is never written through.
	_ = controlTask(t, q, key, rec.ID, "resume")
	time.Sleep(600 * time.Millisecond)
	after, _ := os.ReadFile(canary)
	if string(after) != "SAFE" {
		t.Fatalf("canary file outside destination was modified via symlink: %q", after)
	}
}

func TestLocalQueueInvalidOpDoesNotDeadlockNextCall(t *testing.T) {
	fsys := newTestFS()
	key := testKey()
	q, _, _, _ := newTestQueue(t, fsys, key)
	done := make(chan error, 1)
	go func() {
		if _, err := q.action(`{"op":"copy"}`, key); err == nil {
			done <- errors.New("expected error for copy op")
			return
		}
		// Next call must not block on leaked q.mu.
		if _, err := q.action(`{"op":"tasks"}`, key); err != nil {
			done <- err
			return
		}
		done <- nil
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("subsequent q.action deadlocked after invalid op")
	}
}

func TestLocalQueueExplicitPauseSurvivesRestart(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	fsys.putDir("/NAS/文档")
	fsys.putDir("/NAS/文档/空目录")
	fsys.putDir("/NAS/文档/资料")
	fsys.putFile("/NAS/文档/资料/清单.txt", 42, 1700000100, 9)
	key := testKey()
	q, state, dest, calls := newTestQueue(t, fsys, key)
	// Occupy both slots. Admission should only inspect the root. Pausing
	// while queued must return before either slot becomes available.
	q.sem <- struct{}{}
	q.sem <- struct{}{}
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/文档", Dir: true}}, dest); err != nil {
		t.Fatal(err)
	}
	task := queueTasks(t, q, key)[0]
	if task.State != "queued" || task.Files != 0 || task.Total != 0 {
		t.Fatalf("request walked folder before enqueue: %+v", task)
	}
	if err := controlTask(t, q, key, task.ID, "pause"); err != nil {
		t.Fatal(err)
	}
	waitBatchState(t, q, key, task.ID, "paused")
	q.close()
	before := calls.Load()
	restored := newLocalQueue(state, "", nil, q.openFn, q.keyFn, q.publishFn)
	defer restored.close()
	restored.restore()
	jobs := queueTasks(t, restored, key)
	if len(jobs) != 1 || jobs[0].State != "paused" || calls.Load() != before {
		t.Fatalf("manually paused task was auto-started: %+v", jobs)
	}
	if err := controlTask(t, restored, key, task.ID, "resume"); err != nil {
		t.Fatal(err)
	}
	v := waitBatchState(t, restored, key, task.ID, "done", "failed")
	if v.State != "done" || v.Bytes != 42 || v.Files != 1 {
		t.Fatalf("resume failed: %+v", v)
	}
	if st, e := os.Stat(filepath.Join(dest, "文档", "空目录")); e != nil || !st.IsDir() {
		t.Fatal("empty folder missing", e)
	}
	if data, e := os.ReadFile(filepath.Join(dest, "文档", "资料", "清单.txt")); e != nil || len(data) != 42 {
		t.Fatal("nested item missing", e)
	}
}

func TestLocalQueuePreservesFailedStateAndUserDirectories(t *testing.T) {
	key := testKey()
	q, state, dest, calls := newTestQueue(t, newTestFS(), key)
	if err := os.Mkdir(filepath.Join(dest, "before"), 0700); err != nil {
		t.Fatal(err)
	}
	b := &localBatch{ID: strings.Repeat("6", 32), Name: "file.txt", Source: "NAS/file.txt", DestRoot: dest,
		PairHash: pairDigest(key), Key: key, Created: time.Now(), State: "canceled", canceled: true, Items: []localFileSpec{{LocalRel: "file.txt", Size: 42}}}
	if err := b.ensureLocalDir("before/new/file.txt"); err != nil {
		t.Fatal(err)
	}
	b.cleanupCancelled(q)
	if _, err := os.Stat(filepath.Join(dest, "before", "new")); !os.IsNotExist(err) {
		t.Fatal("left empty task directory")
	}
	if _, err := os.Stat(filepath.Join(dest, "before")); err != nil {
		t.Fatal("cancellation removed preexisting folder")
	}
	b.mu.Lock()
	b.State = "failed"
	b.canceled = false
	b.mu.Unlock()
	q.mu.Lock()
	q.order = []string{b.ID}
	q.batches[b.ID] = b
	q.mu.Unlock()
	q.close()
	restored := newLocalQueue(state, "", nil, q.openFn, q.keyFn, q.publishFn)
	defer restored.close()
	restored.restore()
	if jobs := queueTasks(t, restored, key); len(jobs) != 1 || jobs[0].State != "failed" || calls.Load() != 0 {
		t.Fatalf("failed job was auto-started: %+v", jobs)
	}
}

func TestLocalQueueSourceChangeRejectsBlindRetryAndReselect(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	size := 16 * 1024 * 1024
	fsys.putFile("/NAS/mutate.bin", size, 1700002000, 11)
	// Build the replacement content before starting the download so source
	// mutation never races with the transfer finishing on a fast machine.
	newData := make([]byte, size)
	for i := range newData {
		newData[i] = byte(i%251) + 200
	}
	// Gate reads deterministically: hold the transfer once it requests the second
	// chunk (so at least one full chunk of the original file is already staged),
	// swap remote content in place with SAME size (mtime changed), and only then
	// let the remaining reads proceed.
	mutated := make(chan struct{})
	releaseRead := make(chan struct{})
	var mutateOnce, releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseRead) }) }
	defer release()
	fsys.mu.Lock()
	fsys.beforeRead = func(off int64) {
		if off < localChunkSize {
			return
		}
		mutateOnce.Do(func() {
			fsys.mu.Lock()
			fsys.nodes["/NAS/mutate.bin"] = &testNode{data: newData, modTime: time.Unix(1700002999, 0), mode: 0644}
			fsys.mu.Unlock()
			close(mutated)
		})
		<-releaseRead
	}
	fsys.mu.Unlock()

	key := testKey()
	q, state, dest, _ := newTestQueue(t, fsys, key)

	if err := q.submit(key, []localDownloadItem{{Path: "NAS/mutate.bin", Size: int64(size), Modified: 1700002000}}, dest); err != nil {
		t.Fatal(err)
	}
	id := queueTasks(t, q, key)[0].ID
	select {
	case <-mutated:
	case <-time.After(10 * time.Second):
		t.Fatalf("download never reached second chunk; current=%+v", queueTasks(t, q, key))
	}
	// The transfer is still held mid-flight while the source is already changed.
	mid := queueTasks(t, q, key)[0]
	if mid.ID != id || mid.State != "running" || mid.Bytes < localChunkSize || mid.Bytes >= int64(size) {
		t.Fatalf("source mutated while transfer not mid-flight: %+v", mid)
	}
	release()

	fv := waitBatchState(t, q, key, id, "failed")
	if !strings.Contains(fv.Message, "源文件已变化，请重新选择下载") {
		t.Fatalf("unexpected source change message: %q", fv.Message)
	}
	// Old partial part must have been removed and reference cleared.
	if parts, _ := filepath.Glob(filepath.Join(dest, ".islet-part-*.part")); len(parts) != 0 {
		t.Fatalf("stale partial parts left after source change: %v", parts)
	}

	// Explicit retry on source-changed failed task returns a concrete error and
	// never restarts a download with stale metadata.
	dialsBefore := int32(0)
	for _, v := range queueTasks(t, q, key) {
		_ = v
	}
	_ = dialsBefore
	if err := controlTask(t, q, key, id, "retry"); err == nil || !strings.Contains(err.Error(), "源文件已变化") {
		t.Fatalf("expected explicit source-changed retry error, got: %v", err)
	}
	if err := controlTask(t, q, key, id, "resume"); err == nil {
		t.Fatal("resume on failed task must be rejected")
	}
	time.Sleep(300 * time.Millisecond)
	still := queueTasks(t, q, key)[0]
	if still.State != "failed" || still.ID != id {
		t.Fatalf("task restarted despite source-change failure: %+v", still)
	}
	if _, err := os.Lstat(filepath.Join(dest, "mutate.bin")); !os.IsNotExist(err) {
		t.Fatal("changed source content was published under old task")
	}

	// Restart keeps failed state and still refuses blind retry.
	q.close()
	restored := newLocalQueue(state, "", nil, q.openFn, q.keyFn, q.publishFn)
	defer restored.close()
	restored.restore()
	rv := queueTasks(t, restored, key)[0]
	if rv.State != "failed" || !strings.Contains(rv.Message, "源文件已变化") {
		t.Fatalf("source-change failure not preserved across restart: %+v", rv)
	}
	if err := controlTask(t, restored, key, id, "retry"); err == nil || !strings.Contains(err.Error(), "源文件已变化") {
		t.Fatalf("restored task retry should reject with source-changed error, got: %v", err)
	}

	// User re-selects (submit fresh with updated size/mtime): downloads new version cleanly.
	newItem := localDownloadItem{Path: "NAS/mutate.bin", Size: int64(len(newData)), Modified: 1700002999}
	if err := restored.submit(key, []localDownloadItem{newItem}, dest); err != nil {
		t.Fatalf("re-select submit failed: %v", err)
	}
	// Find the newly created batch (ID != id).
	var newID string
	for _, tv := range queueTasks(t, restored, key) {
		if tv.ID != id {
			newID = tv.ID
		}
	}
	if newID == "" {
		t.Fatal("re-selected task not created")
	}
	nd := waitBatchState(t, restored, key, newID, "done")
	if nd.Bytes != int64(len(newData)) {
		t.Fatalf("re-selected bytes mismatch: %d", nd.Bytes)
	}
	published, err := os.ReadFile(filepath.Join(dest, "mutate.bin"))
	if err != nil || !bytes.Equal(published, newData) {
		t.Fatalf("re-selected published content mismatch (err=%v len=%d)", err, len(published))
	}

}

func TestLocalQueuePersistsNewPartNameSynchronouslyAndResumeAfterCrash(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	size := 4 * 1024 * 1024
	fsys.putFile("/NAS/syncpart.bin", size, 1700003100, 17)
	key := testKey()
	state := makeTempDir(t, "lqsyncst")
	dest := makeTempDir(t, "lqsyncdest")
	_, openFn := startTestSFTP(t, fsys)

	// Simulate crash hard (no q.close) mid-transfer via q.workStop() right after part exists.
	q := newLocalQueue(state, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publishNoReplaceTest)
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/syncpart.bin", Size: int64(size), Modified: 1700003100}}, dest); err != nil {
		t.Fatal(err)
	}
	// Wait until part file is allocated AND contains >=256 KiB, then immediately
	// inspect local-queue.json WITHOUT waiting for 125ms persistAsync coalesce.
	partFile := ""
	partBytesOnDisk := int64(0)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		parts, _ := filepath.Glob(filepath.Join(dest, ".islet-part-*.part"))
		if len(parts) == 1 {
			if st, err := os.Stat(parts[0]); err == nil && st.Size() >= 256*1024 {
				partFile = parts[0]
				partBytesOnDisk = st.Size()
				break
			}
		}
		time.Sleep(2 * time.Millisecond)
	}
	if partFile == "" {
		q.close()
		t.Fatal("part file never reached 256 KiB")
	}
	// Hard-kill simulation: cancel workCtx so no more file bytes stream, and read
	// manifest immediately (synchronous persist must have already recorded part).
	q.workStop()
	raw, err := os.ReadFile(filepath.Join(state, "local-queue.json"))
	if err != nil {
		t.Fatalf("read manifest right after part write: %v", err)
	}
	var disk []localBatchDisk
	if err := json.Unmarshal(raw, &disk); err != nil || len(disk) != 1 || len(disk[0].Items) != 1 {
		t.Fatalf("bad manifest: %s (err=%v)", raw, err)
	}
	wantBase := filepath.Base(partFile)
	if disk[0].Items[0].Part != wantBase {
		t.Fatalf("new part name not persisted synchronously: manifest has %q, disk has %q (bytes=%d)", disk[0].Items[0].Part, wantBase, partBytesOnDisk)
	}
	// Wait for q goroutine to exit (without close persisting over anything).
	for i := 0; i < 100; i++ {
		q.mu.Lock()
		b := q.batches[disk[0].ID]
		q.mu.Unlock()
		b.mu.Lock()
		running := b.running
		b.mu.Unlock()
		if !running {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Fresh queue on same state resumes from part bytes and produces correct file.
	q2 := newLocalQueue(state, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publishNoReplaceTest)
	defer q2.close()
	q2.restore()
	bID := disk[0].ID
	done := waitBatchState(t, q2, key, bID, "done")
	if done.Bytes != int64(size) {
		t.Fatalf("resumed bytes=%d", done.Bytes)
	}
	got, err := os.ReadFile(filepath.Join(dest, "syncpart.bin"))
	if err != nil || !bytes.Equal(got, fsys.nodes["/NAS/syncpart.bin"].data) {
		t.Fatalf("resumed content mismatch after crash: err=%v len=%d", err, len(got))
	}
	left, _ := filepath.Glob(filepath.Join(dest, ".islet-part-*.part"))
	if len(left) != 0 {
		t.Fatalf("part files left after completion: %v", left)
	}
}

func TestLocalQueueUnmountedDestinationPreservedSafeAndManualResume(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	fsys.putDir("/NAS/包")
	fsys.putFile("/NAS/包/a.txt", 32*1024, 1700003200, 4)
	fsys.putFile("/NAS/包/b.bin", 256*1024, 1700003201, 5)
	key := testKey()

	// Simulate external volume root as a mount-point directory with a nested folder.
	volRoot := makeTempDir(t, "lqvol")
	dest := filepath.Join(volRoot, "SaveHere")
	if err := os.Mkdir(dest, 0755); err != nil {
		t.Fatal(err)
	}
	state := makeTempDir(t, "lqvolst")
	_, openFn := startTestSFTP(t, fsys)
	publish := func(temp, to string) error { return publishNoReplaceTest(temp, to) }

	q1 := newLocalQueue(state, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publish)
	// Occupy both slots so the batch stays queued (never starts or touches disk).
	q1.sem <- struct{}{}
	q1.sem <- struct{}{}
	if err := q1.submit(key, []localDownloadItem{{Path: "NAS/包", Dir: true}}, dest); err != nil {
		t.Fatal(err)
	}
	id := queueTasks(t, q1, key)[0].ID
	if err := controlTask(t, q1, key, id, "pause"); err != nil {
		t.Fatal(err)
	}
	waitBatchState(t, q1, key, id, "paused")
	q1.close()
	<-q1.sem
	<-q1.sem

	// Unmount external volume: remove volRoot completely.
	if err := os.RemoveAll(volRoot); err != nil {
		t.Fatal(err)
	}

	// Restart while volume is unmounted: record MUST survive, never auto-start.
	callsBefore := 0
	_ = callsBefore
	q2 := newLocalQueue(state, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publish)
	q2.restore()
	time.Sleep(200 * time.Millisecond)
	tasks := queueTasks(t, q2, key)
	if len(tasks) != 1 || tasks[0].ID != id {
		t.Fatalf("unmounted-destination task was lost on load: %+v", tasks)
	}
	if tasks[0].State == "running" || tasks[0].State == "queued" {
		t.Fatalf("unmounted-destination task auto-started: %+v", tasks[0])
	}
	// Resume while volume missing must fail clearly and never create dest on system disk.
	if err := controlTask(t, q2, key, id, "resume"); err == nil {
		t.Fatal("resume succeeded while destination volume unmounted")
	}
	if _, err := os.Lstat(dest); !os.IsNotExist(err) {
		t.Fatal("resume created DestRoot on system disk while volume unmounted")
	}
	// Persisted manifest still contains the task after these rejected operations.
	raw, err := os.ReadFile(filepath.Join(state, "local-queue.json"))
	if err != nil || !strings.Contains(string(raw), id) {
		t.Fatalf("task dropped from persisted JSON while unmounted: %s (%v)", raw, err)
	}
	q2.close()

	// Remount volume (fresh empty folder) and restart: task survives and manual resume works.
	if err := os.MkdirAll(dest, 0755); err != nil {
		t.Fatal(err)
	}
	q3 := newLocalQueue(state, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publish)
	defer q3.close()
	q3.restore()
	// Task may be resumed manually via resume or retry depending on preserved state.
	tasks = queueTasks(t, q3, key)
	if len(tasks) != 1 {
		t.Fatalf("task missing after remount: %+v", tasks)
	}
	if err := controlTask(t, q3, key, id, "resume"); err != nil {
		// paused or queued -> resume; failed -> retry
		if err2 := controlTask(t, q3, key, id, "retry"); err2 != nil {
			t.Fatalf("resume/retry after remount failed: %v / %v", err, err2)
		}
	}
	v := waitBatchState(t, q3, key, id, "done")
	if v.State != "done" {
		t.Fatalf("task not done after remount: %+v", v)
	}
	if data, err := os.ReadFile(filepath.Join(dest, "包", "a.txt")); err != nil || len(data) != 32*1024 {
		t.Fatalf("file missing after remount resume: %v", err)
	}
	if st, err := os.Stat(filepath.Join(dest, "包")); err != nil || !st.IsDir() {
		t.Fatal("folder directory missing after remount resume")
	}

	// Symlink attack while volume is unmounted: replacing DestRoot with a symlink
	// (or placing symlinks inside items) must be rejected by lexical validation on load
	// and never followed for cancel cleanup or write.
	volRoot2 := makeTempDir(t, "lqvol2")
	dest2 := filepath.Join(volRoot2, "OfflineDir")
	if err := os.Mkdir(dest2, 0755); err != nil {
		t.Fatal(err)
	}
	state2 := makeTempDir(t, "lqvol2st")
	rec := localBatchDisk{
		ID: strings.Repeat("7", 32), Name: "evil.txt", Source: "NAS/包/a.txt", DestRoot: dest2, PairHash: pairDigest(key),
		Created: time.Now(), State: "running",
		Items: []localFileSpec{{RemoteRel: "", LocalRel: "evil.txt", Part: ".islet-part-aaaaaaaaaaaaaaaa.part", Size: 32 * 1024, Modified: 1700003200}},
		Total: 32 * 1024,
	}
	blob, _ := json.Marshal([]localBatchDisk{rec})
	_ = os.WriteFile(filepath.Join(state2, "local-queue.json"), blob, 0600)
	if err := os.RemoveAll(volRoot2); err != nil {
		t.Fatal(err)
	}
	qOff := newLocalQueue(state2, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publish)
	tasksOff := queueTasks(t, qOff, key)
	if len(tasksOff) != 1 {
		t.Fatalf("expected offline task retained, got %+v", tasksOff)
	}
	// Now attacker plants a symlink at dest2 pointing to an innocent local folder with canary files.
	if err := os.MkdirAll(dest2, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(dest2); err != nil {
		t.Fatal(err)
	}
	innocent := makeTempDir(t, "lqinnocent")
	canaryFile := filepath.Join(innocent, ".islet-part-aaaaaaaaaaaaaaaa.part")
	if err := os.WriteFile(canaryFile, []byte("CANARY"), 0600); err != nil {
		t.Fatal(err)
	}
	requireQueueSymlink(t, innocent, dest2)
	// Reload: symlink DestRoot must be rejected & purged from manifest (not retained).
	qReload := newLocalQueue(state2, "", func() []string { return nil }, openFn, func() localPairKey { return key }, publish)
	if got := queueTasks(t, qReload, key); len(got) != 0 {
		t.Fatalf("symlink DestRoot offline task was retained: %+v", got)
	}
	qReload.close()
	// Also on live qOff (loaded before symlink was planted): cancel must not delete through symlink.
	_ = os.Remove(dest2) // remove symlink so symlink itself is cleaned up; create symlink again to test direct cancel guard
	requireQueueSymlink(t, innocent, dest2)
	_ = controlTask(t, qOff, key, rec.ID, "cancel")
	time.Sleep(200 * time.Millisecond)
	if data, err := os.ReadFile(canaryFile); err != nil || string(data) != "CANARY" {
		t.Fatalf("cancel deleted file through symlink target: data=%q err=%v", data, err)
	}
	qOff.close()
}

func TestLocalQueueVirtualHomeAndUsers(t *testing.T) {
	fsys := newTestFS()
	for _, p := range []string{"/NAS", "/NAS/卷", "/NAS/卷/home", "/NAS/卷/home/mei", "/NAS/卷/Users", "/NAS/卷/Users/mei"} {
		fsys.putDir(p)
	}
	fsys.putFile("/NAS/卷/home/mei/报告.txt", 42, 1700000100, 1)
	fsys.putFile("/NAS/卷/Users/mei/照片.jpg", 48, 1700000101, 2)
	fsys.putFile("/NAS/卷/Users/mei/.secret", 13, 1700000102, 3)
	key := testKey()
	q, _, dest, _ := newTestQueue(t, fsys, key)
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/卷", Dir: true}, {Path: "NAS/卷/home/mei/报告.txt", Size: 42, Modified: 1700000100}}, dest); err != nil {
		t.Fatal(err)
	}
	tasks := queueTasks(t, q, key)
	if len(tasks) != 2 {
		t.Fatal("missing tasks", tasks)
	}
	for _, task := range tasks {
		waitBatchState(t, q, key, task.ID, "done")
	}
	for p, size := range map[string]int64{"报告.txt": 42, "卷/home/mei/报告.txt": 42, "卷/Users/mei/照片.jpg": 48} {
		st, err := os.Stat(filepath.Join(dest, p))
		if err != nil || st.Size() != size {
			t.Fatal("missing virtual directory download", p, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dest, "卷/Users/mei/.secret")); !os.IsNotExist(err) {
		t.Fatal("hidden entry exposed")
	}
	if _, _, err := remoteExplorerPath("NAS/卷/Users/mei/AppData/file.txt"); err == nil {
		t.Fatal("protected component allowed")
	}
	if !validPersistedRel("卷/home/mei/报告.txt", false, false) || validPersistedRel("卷/Users/mei/.secret", false, false) {
		t.Fatal("unsafe or missing persisted path")
	}
	for _, name := range []string{"home", "Users"} {
		root := filepath.Join(dest, name)
		if err := os.Mkdir(root, 0700); err != nil {
			t.Fatal(err)
		}
		if _, err := q.validateLocalDestination(root); err == nil {
			t.Fatal("protected destination accepted")
		}
	}
}

func TestLocalQueueResumeWithSameMetadata(t *testing.T) {
	fsys := newTestFS()
	fsys.putDir("/NAS")
	const size = 4 << 20
	const mod = 1700000200
	fsys.putFile("/NAS/data.bin", size, mod, 7)
	key := testKey()
	q, _, dest, _ := newTestQueue(t, fsys, key)
	if err := q.submit(key, []localDownloadItem{{Path: "NAS/data.bin", Size: size, Modified: mod}}, dest); err != nil {
		t.Fatal(err)
	}
	id := queueTasks(t, q, key)[0].ID
	end := time.Now().Add(5 * time.Second)
	for queueTasks(t, q, key)[0].Bytes < localChunkSize {
		if time.Now().After(end) {
			t.Fatal("no data received")
		}
		time.Sleep(time.Millisecond)
	}
	if err := controlTask(t, q, key, id, "pause"); err != nil {
		t.Fatal(err)
	}
	waitBatchState(t, q, key, id, "paused")
	q.mu.Lock()
	batch := q.batches[id]
	q.mu.Unlock()
	for {
		batch.mu.Lock()
		running := batch.running
		saved := batch.Bytes
		batch.mu.Unlock()
		if !running {
			if saved == 0 || saved >= size {
				t.Fatalf("missing partial file: %d", saved)
			}
			break
		}
		if time.Now().After(end) {
			t.Fatal("pause did not stop reader")
		}
		time.Sleep(time.Millisecond)
	}

	// The tail of the saved prefix stays identical, so a short probe is
	// insufficient. The resulting file would match neither source version.
	fsys.mu.Lock()
	data := fsys.nodes["/NAS/data.bin"].data
	data[0], data[size-1] = 19, 28
	fsys.mu.Unlock()
	if err := controlTask(t, q, key, id, "resume"); err != nil {
		t.Fatal(err)
	}
	got := waitBatchState(t, q, key, id, "failed", "done")
	if got.State != "failed" || !strings.Contains(got.Message, "源文件已变化") || got.Bytes != 0 {
		t.Fatalf("mixed download: %+v", got)
	}
	if err := controlTask(t, q, key, id, "retry"); err == nil {
		t.Fatal("stale version reused")
	}
	files, err := os.ReadDir(dest)
	if err != nil || len(files) != 0 {
		t.Fatalf("mixed file or partial left behind: %v %v", files, err)
	}
}
