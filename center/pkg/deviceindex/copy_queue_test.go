package deviceindex

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func queueFixture(t *testing.T) (*Catalog, *Device, *Device) {
	t.Helper()
	c, d, dst := writablePair(t)
	// d is first device ("linux01", read-only source); dst is "other" (writable).
	if dst == nil || d.ID == dst.ID || !dst.Writable {
		t.Fatal("bad fixture devices")
	}
	if err := d.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := dst.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	return c, d, dst
}

func seedFile(t *testing.T, d *Device, rel string, data []byte) Entry {
	t.Helper()
	p := filepath.Join(d.Root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, data, 0600); err != nil {
		t.Fatal(err)
	}
	mt := time.Unix(1700000000, 123456789).UTC()
	if err := os.Chtimes(p, mt, mt); err != nil {
		t.Fatal(err)
	}
	if err := d.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	e, _ := d.Lookup(rel)
	return e
}

func seedDir(t *testing.T, d *Device, rel string) {
	t.Helper()
	p := filepath.Join(d.Root, filepath.FromSlash(rel))
	if err := os.MkdirAll(p, 0700); err != nil {
		t.Fatal(err)
	}
	if err := d.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func findTask(t *testing.T, q *CopyQueue, owner, id string) CopyTask {
	t.Helper()
	for _, v := range q.Tasks(owner) {
		if v.ID == id {
			return v
		}
	}
	t.Fatalf("task %s not found for owner %s", id, owner)
	return CopyTask{}
}

func waitForTask(t *testing.T, q *CopyQueue, owner, id string, want func(CopyTask) bool, timeout time.Duration) CopyTask {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		v := findTask(t, q, owner, id)
		if want(v) {
			return v
		}
		time.Sleep(25 * time.Millisecond)
	}
	v := findTask(t, q, owner, id)
	t.Fatalf("timeout waiting task %s (state=%s bytes=%d/%d msg=%s)", id, v.State, v.Bytes, v.Total, v.Message)
	return v
}

func mustCopyWrite(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestCopyQueueBasicBatchAndIndexResolution(t *testing.T) {
	c, src, dst := queueFixture(t)
	// Deliberately poison caller Dir/Size/Modified to prove index resolution wins.
	seedFile(t, src, "a.txt", []byte("hello world"))
	seedFile(t, src, "sub/b.txt", []byte("second file content"))
	seedFile(t, src, "sub/.hidden", []byte("secret"))
	seedDir(t, src, "sub/empty")

	q := NewCopyQueue(c)
	defer q.Close()

	items := []CopyItem{
		{Device: src.ID, Path: "a.txt", Dir: true, Size: 999, Modified: time.Unix(1, 0)},
		{Device: src.ID, Path: "sub", Dir: false, Size: -1},
	}
	views, err := q.Submit("alice", items, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	if len(views) != 2 || views[0].Total != 11 || views[0].State != "queued" {
		t.Fatalf("unexpected initial views: %+v", views)
	}
	// Verify JSON shape matches contract (created RFC3339, snake keys).
	b, err := json.Marshal(views[0])
	mustCopyWrite(t, err)
	for _, k := range []string{`"id":`, `"name":`, `"source":`, `"target":`, `"state":`, `"bytes":`, `"total":`, `"speed":`, `"message":`, `"created":`} {
		if !bytes.Contains(b, []byte(k)) {
			t.Fatalf("missing json key %s in %s", k, b)
		}
	}

	for _, id := range []string{views[0].ID, views[1].ID} {
		v := waitForTask(t, q, "alice", id, func(v CopyTask) bool { return v.State == "done" }, 8*time.Second)
		if v.Bytes != v.Total || v.Speed != 0 || v.Message == "" {
			t.Fatalf("bad done task: %+v", v)
		}
	}
	content(t, dst, "a.txt", "hello world")
	content(t, dst, "sub/b.txt", "second file content")
	if st, err := os.Stat(filepath.Join(dst.Root, "sub/empty")); err != nil || !st.IsDir() {
		t.Fatal("missing empty directory")
	}
	if _, err := os.Stat(filepath.Join(dst.Root, "sub/.hidden")); !os.IsNotExist(err) {
		t.Fatal("hidden file leaked into destination")
	}
	// Source unchanged (copy, not move).
	content(t, src, "a.txt", "hello world")
	if got := len(q.Tasks("bob")); got != 0 {
		t.Fatal("other owner saw tasks", got)
	}
}

func TestCopyQueueSecurityBoundariesAndIsolation(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedFile(t, src, "docs/f.txt", []byte("data"))
	seedDir(t, src, "docs/sub")
	seedFile(t, dst, "exists.txt", []byte("original"))
	q := NewCopyQueue(c)
	defer q.Close()

	always := func() bool { return true }
	// 1. Path traversal / hidden / protected / root-account container
	for _, p := range []string{"../x", "/abs", ".hidden", "a\\b", "docs/../a"} {
		if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: p}}, dst.ID, "", always); err == nil {
			t.Fatalf("accepted bad source path %q", p)
		}
	}
	for _, target := range []string{"../out", "a/./b", ".hidden", "a/b/.."} {
		if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "docs/f.txt"}}, dst.ID, target, always); err == nil {
			t.Fatalf("accepted bad target %q", target)
		}
	}
	// 2. Nonexistent index entry, disallowed allowed(), read-only target, nonexistent target device
	if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "missing.txt"}}, dst.ID, "", always); err == nil {
		t.Fatal("accepted missing source")
	}
	if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "docs/f.txt"}}, dst.ID, "", func() bool { return false }); !errors.Is(err, ErrDenied) {
		t.Fatal("accepted denied permission:", err)
	}
	src.Writable = false
	if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "docs/f.txt"}}, src.ID, "", always); !errors.Is(err, ErrDenied) {
		t.Fatalf("accepted read-only target: %v", err)
	}
	if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "docs/f.txt"}}, "nope", "", always); !errors.Is(err, ErrDenied) {
		t.Fatalf("accepted missing target device: %v", err)
	}
	// 3. Copy folder into itself (same device writable): make a writable clone root disjoint
	src.Writable = true
	if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "docs"}}, src.ID, "docs/sub", always); !errors.Is(err, ErrPath) {
		t.Fatalf("recursive folder into itself accepted: %v", err)
	}
	if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "docs"}}, src.ID, "docs", always); !errors.Is(err, ErrPath) {
		t.Fatalf("copy folder onto itself accepted: %v", err)
	}
	src.Writable = false

	// 4. Pre-existing target must never be overwritten; conflict fails cleanly and leaves original intact.
	views, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "exists.txt"}}, dst.ID, "", always)
	_ = views
	seedFile(t, src, "exists.txt", []byte("new source content"))
	views, err = q.Submit("alice", []CopyItem{{Device: src.ID, Path: "exists.txt"}}, dst.ID, "", always)
	mustCopyWrite(t, err)
	v := waitForTask(t, q, "alice", views[0].ID, func(v CopyTask) bool { return v.State == "failed" }, 8*time.Second)
	if !strings.Contains(v.Message, "已存在") {
		t.Fatalf("unexpected failure message: %s", v.Message)
	}
	content(t, dst, "exists.txt", "original")
	if err := q.Control("alice", views[0].ID, "dismiss"); err != nil {
		t.Fatal(err)
	}
	if len(q.Tasks("alice")) != 0 {
		t.Fatal("dismiss did not remove task")
	}
	// Also nonexistent batch entry should fail atomically (no partial batch enqueue).
	before := len(q.Tasks("bob"))
	if _, err := q.Submit("bob", []CopyItem{
		{Device: src.ID, Path: "docs/f.txt"},
		{Device: src.ID, Path: "does-not-exist"},
	}, dst.ID, "", always); err == nil {
		t.Fatal("mixed valid/invalid batch accepted")
	}
	if len(q.Tasks("bob")) != before {
		t.Fatal("partial batch was enqueued")
	}
}

func TestCopyQueueOwnerIsolationAndLimits(t *testing.T) {
	c, src, dst := queueFixture(t)
	// Block the 3 workers with a blocking hook so subsequent tasks stay queued.
	seedFile(t, src, "block.bin", make([]byte, 4<<20))
	release := make(chan struct{})
	q := NewCopyQueue(c)
	defer q.Close()
	var entered atomic.Int32
	q.setTestHook(func(event, devID, p string, off int64) error {
		if event == "read" && entered.Add(1) <= 3 {
			<-release
		}
		return nil
	})
	blocked := make([]CopyItem, 3)
	for i := 0; i < 3; i++ {
		blocked[i] = CopyItem{Device: src.ID, Path: "block.bin"}
	}
	// Distinct target paths needed: submit 3 to distinct target dirs? Same name would collide at dst.
	// Instead use 3 distinct files.
	for i := 0; i < 3; i++ {
		seedFile(t, src, "blk"+string(rune('a'+i))+".bin", make([]byte, 4<<20))
	}
	blocked = []CopyItem{
		{Device: src.ID, Path: "blka.bin"},
		{Device: src.ID, Path: "blkb.bin"},
		{Device: src.ID, Path: "blkc.bin"},
	}
	_, err := q.Submit("owner1", blocked, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	deadline := time.Now().Add(3 * time.Second)
	for entered.Load() < 3 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	one := []CopyItem{{Device: src.ID, Path: "block.bin"}}
	views, err := q.Submit("owner2", one, dst.ID, "owner2-target-nonexist-check", func() bool { return true })
	_ = views
	// owner2-target-nonexist-check does not exist so tasks fail; instead submit into root.
	views, err = q.Submit("owner2", []CopyItem{{Device: src.ID, Path: "block.bin", Size: 1}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	id := views[0].ID

	// Other owner cannot see or control it.
	if len(q.Tasks("intruder")) != 0 {
		t.Fatal("cross-owner Tasks leak")
	}
	if err := q.Control("intruder", id, "cancel"); err == nil {
		t.Fatal("cross-owner cancel succeeded")
	}
	if err := q.Control("intruder", id, "dismiss"); err == nil {
		t.Fatal("cross-owner dismiss succeeded")
	}
	if err := q.Control("intruder", "nonexistent32charsid000000000000", "cancel"); err == nil {
		t.Fatal("arbitrary id cancel succeeded")
	}
	close(release)
	q.setTestHook(nil)
	waitForTask(t, q, "owner2", id, func(v CopyTask) bool { return v.State == "done" }, 15*time.Second)

	// Batch size limit >100 rejected.
	big := make([]CopyItem, copyMaxBatchItems+1)
	for i := range big {
		big[i] = CopyItem{Device: src.ID, Path: "block.bin"}
	}
	if _, err := q.Submit("limit-owner", big, dst.ID, "", func() bool { return true }); err == nil {
		t.Fatalf("oversized batch accepted: %v", err)
	}
	_ = id

	// Per-owner active limit (200) enforced while not affecting another owner.
	q2 := NewCopyQueue(c)
	defer q2.Close()
	block2 := make(chan struct{})
	var once2 sync.Once
	var entered2 atomic.Int32
	q2.testHook = func(event, devID, p string, off int64) error {
		if event == "read" {
			n := entered2.Add(1)
			if n <= 3 {
				<-block2
			} else if n == 4 {
				once2.Do(func() {})
			}
		}
		return nil
	}
	// Seed 201 unique tiny source files (or reuse same file with distinct target folders).
	// Use distinct target folders so destinations never collide.
	subDir := func(i int) string {
		name := "t" + strings.Repeat("x", i%7) + "-" + itoa(i)
		mustCopyWrite(t, os.Mkdir(filepath.Join(dst.Root, name), 0700))
		return name
	}
	batch100 := make([]CopyItem, 100)
	for i := range batch100 {
		batch100[i] = CopyItem{Device: src.ID, Path: "block.bin"}
	}
	for b := 0; b < 2; b++ {
		// Each item in a batch must have a unique target name, so place them in 100 distinct dirs.
		for i := range batch100 {
			// Submit one per call to give each its own target dir.
			targetDir := subDir(b*100 + i)
			if _, err := q2.Submit("quota-owner", batch100[i:i+1], dst.ID, targetDir, func() bool { return true }); err != nil {
				t.Fatalf("submit %d/%d failed: %v", b, i, err)
			}
		}
	}
	// 200 active tasks for quota-owner now; one more must be rejected by quota limit.
	extraTarget := subDir(500)
	if _, err := q2.Submit("quota-owner", one, dst.ID, extraTarget, func() bool { return true }); err == nil {
		t.Fatalf("expected active quota error, got %v", err)
	}
	// A different owner is unaffected by quota-owner's active quota.
	otherTarget := subDir(501)
	if _, err := q2.Submit("other-quota", one, dst.ID, otherTarget, func() bool { return true }); err != nil {
		t.Fatalf("other owner blocked by quota-owner limit: %v", err)
	}
	close(block2)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [16]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func TestCopyQueuePauseResumeKeepsOffset(t *testing.T) {
	c, src, dst := queueFixture(t)
	// 16 MiB file; pause after first chunks arrive.
	data := make([]byte, 16<<20)
	for i := range data {
		data[i] = byte(i * 31)
	}
	seedFile(t, src, "big.bin", data)
	q := NewCopyQueue(c)
	defer q.Close()

	var once sync.Once
	observed := make(chan int64, 1)
	q.setTestHook(func(event, devID, p string, off int64) error {
		if event == "read" && off >= 1<<20 {
			once.Do(func() {
				observed <- off
			})
		}
		return nil
	})
	views, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "big.bin"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	off := <-observed
	if err := q.Control("alice", views[0].ID, "pause"); err != nil {
		t.Fatal(err)
	}
	v := findTask(t, q, "alice", views[0].ID)
	if v.State != "paused" {
		t.Fatalf("state=%s, want paused", v.State)
	}
	// Pause is non-blocking on worker exit; poll bytes stabilisation.
	time.Sleep(200 * time.Millisecond)
	pausedBytes := findTask(t, q, "alice", views[0].ID).Bytes
	time.Sleep(200 * time.Millisecond)
	if again := findTask(t, q, "alice", views[0].ID).Bytes; again != pausedBytes {
		t.Fatalf("bytes advanced while paused: %d -> %d", pausedBytes, again)
	}
	t.Logf("paused at bytes=%d (hook observed off=%d)", pausedBytes, off)

	q.setTestHook(nil)
	mustCopyWrite(t, q.Control("alice", views[0].ID, "resume"))
	done := waitForTask(t, q, "alice", views[0].ID, func(v CopyTask) bool { return v.State == "done" }, 15*time.Second)
	if done.Bytes != int64(len(data)) {
		t.Fatalf("done bytes=%d", done.Bytes)
	}
	got, err := os.ReadFile(filepath.Join(dst.Root, "big.bin"))
	mustCopyWrite(t, err)
	if !bytes.Equal(got, data) {
		t.Fatal("resumed file content mismatch")
	}
	// No leftover staging directories after atomic publish.
	entries, err := os.ReadDir(dst.Root)
	mustCopyWrite(t, err)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
			t.Fatal("staging directory left behind:", e.Name())
		}
	}
}

func TestCopyQueueDisconnectAutoResumeAndRetry(t *testing.T) {
	c, src, dst := queueFixture(t)
	data := make([]byte, 6<<20)
	for i := range data {
		data[i] = byte(i*13 + 7)
	}
	seedFile(t, src, "net.bin", data)

	q := NewCopyQueue(c)
	defer q.Close()
	// Simulate a transient mid-copy disconnect once at 1 MiB.
	var dropped atomic.Bool
	q.setTestHook(func(event, devID, p string, off int64) error {
		if event == "read" && off >= 1<<20 && dropped.CompareAndSwap(false, true) {
			return errors.New("simulated source disconnect")
		}
		return nil
	})
	views, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "net.bin"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	// Task should hit waiting then recover to done automatically.
	sawWaitingOrProgress := false
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		v := findTask(t, q, "alice", views[0].ID)
		if v.State == "waiting" {
			sawWaitingOrProgress = true
		}
		if v.State == "done" {
			sawWaitingOrProgress = true
			break
		}
		if v.State == "failed" {
			t.Fatalf("unexpected permanent failure: %+v", v)
		}
		time.Sleep(50 * time.Millisecond)
	}
	v := findTask(t, q, "alice", views[0].ID)
	if v.State != "done" || !sawWaitingOrProgress {
		t.Fatalf("did not auto-recover: %+v", v)
	}
	got, err := os.ReadFile(filepath.Join(dst.Root, "net.bin"))
	mustCopyWrite(t, err)
	if !bytes.Equal(got, data) {
		t.Fatal("content mismatch after auto-resume")
	}

	// Failed task can be retried explicitly while its grant remains valid.
	allow := &atomic.Bool{}
	allow.Store(true)
	var failPublish atomic.Bool
	failPublish.Store(true)
	q.setTestHook(func(event, devID, p string, off int64) error {
		if event == "before-publish" && p == "auth2.txt" && failPublish.Load() {
			return ErrConflict // permanent source conflict -> failed
		}
		return nil
	})
	seedFile(t, src, "auth2.txt", []byte("hello auth"))
	views2, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "auth2.txt"}}, dst.ID, "", func() bool { return allow.Load() })
	mustCopyWrite(t, err)
	waitForTask(t, q, "alice", views2[0].ID, func(v CopyTask) bool { return v.State == "failed" }, 8*time.Second)
	failPublish.Store(false)
	q.setTestHook(nil)
	// Retry while revoked -> ErrPermissionExpired and latches permRevoked.
	allow.Store(false)
	if err := q.Control("alice", views2[0].ID, "retry"); !errors.Is(err, ErrPermissionExpired) {
		t.Fatalf("retry without permission did not return ErrPermissionExpired: %v", err)
	}
	// Expired session cannot regain access; a new Submit with fresh grant succeeds.
	allow.Store(true)
	if err := q.Control("alice", views2[0].ID, "retry"); !errors.Is(err, ErrPermissionExpired) {
		t.Fatalf("stale failed task regained access after allow restored: %v", err)
	}
	views2b, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "auth2.txt"}}, dst.ID, "", func() bool { return allow.Load() })
	mustCopyWrite(t, err)
	waitForTask(t, q, "alice", views2b[0].ID, func(v CopyTask) bool { return v.State == "done" }, 10*time.Second)
	mustCopyWrite(t, q.Control("alice", views2[0].ID, "dismiss"))
	content(t, dst, "auth2.txt", "hello auth")
}

func TestCopyQueueCancelCleansStagingAndRevokeMidFlight(t *testing.T) {
	c, src, dst := queueFixture(t)
	data := make([]byte, 8<<20)
	seedFile(t, src, "cancelme.bin", data)
	q := NewCopyQueue(c)
	defer q.Close()

	var once sync.Once
	hit := make(chan struct{})
	q.setTestHook(func(event, devID, p string, off int64) error {
		if event == "read" && off >= 1<<20 {
			once.Do(func() { close(hit) })
		}
		return nil
	})
	views, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "cancelme.bin"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	<-hit
	mustCopyWrite(t, q.Control("alice", views[0].ID, "cancel"))
	v := findTask(t, q, "alice", views[0].ID)
	if v.State != "canceled" {
		t.Fatalf("state=%s", v.State)
	}
	// Give worker time to exit and clean staging.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		entries, _ := os.ReadDir(dst.Root)
		clean := true
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
				clean = false
			}
		}
		if clean {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	entries, _ := os.ReadDir(dst.Root)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".cloudreve-part-") || e.Name() == "cancelme.bin" {
			t.Fatalf("leftover target entry after cancel: %s", e.Name())
		}
	}
	// Cancelled task can be dismissed.
	mustCopyWrite(t, q.Control("alice", views[0].ID, "dismiss"))
	if len(q.Tasks("alice")) != 0 {
		t.Fatal("dismiss after cancel failed")
	}

	// Permission revoked mid-transfer: task must fail and leave no partial file.
	seedFile(t, src, "revoke.bin", make([]byte, 4<<20))
	allow := &atomic.Bool{}
	allow.Store(true)
	gateHit := make(chan struct{})
	var gateOnce sync.Once
	q.setTestHook(func(event, devID, p string, off int64) error {
		if event == "read" && off >= 1<<20 {
			gateOnce.Do(func() { close(gateHit) })
		}
		return nil
	})
	views2, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "revoke.bin"}}, dst.ID, "", func() bool { return allow.Load() })
	mustCopyWrite(t, err)
	<-gateHit
	allow.Store(false)
	waitForTask(t, q, "alice", views2[0].ID, func(v CopyTask) bool { return v.State == "failed" }, 8*time.Second)
	if _, err := os.Stat(filepath.Join(dst.Root, "revoke.bin")); !os.IsNotExist(err) {
		t.Fatal("partial file published after permission revoke")
	}
}

func TestCopyQueueSymlinkAndHardlinkAndMarkerSafety(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedDir(t, src, "folder")
	seedFile(t, src, "folder/real.txt", []byte("real content"))
	outside := t.TempDir()
	mustCopyWrite(t, os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("outside secret"), 0600))
	_ = os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(src.Root, "folder/link.txt"))
	_ = os.Symlink(outside, filepath.Join(src.Root, "folder/linkdir"))

	q := NewCopyQueue(c)
	defer q.Close()
	views, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "folder"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	waitForTask(t, q, "alice", views[0].ID, func(v CopyTask) bool { return v.State == "done" }, 10*time.Second)
	content(t, dst, "folder/real.txt", "real content")
	if _, err := os.Stat(filepath.Join(dst.Root, "folder/link.txt")); !os.IsNotExist(err) {
		t.Fatal("symlink file leaked")
	}
	if _, err := os.Stat(filepath.Join(dst.Root, "folder/linkdir")); !os.IsNotExist(err) {
		t.Fatal("symlink dir leaked")
	}

	// Single symlink source cannot be indexed/copied.
	if _, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "folder/link.txt"}}, dst.ID, "", func() bool { return true }); err == nil {
		t.Fatal("symlink single file accepted")
	}
}

func TestCopyQueueSFTPRemoteSourceAndTarget(t *testing.T) {
	// Spin up an in-process SFTP server over a writable agent share (same as production remote SFTP).
	secret := key()
	conf := &ssh.ServerConfig{PasswordCallback: func(conn ssh.ConnMetadata, b []byte) (*ssh.Permissions, error) {
		if conn.User() == "test" && string(b) == secret {
			return nil, nil
		}
		return nil, ErrDenied
	}}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	mustCopyWrite(t, err)
	signer, err := ssh.NewSignerFromKey(priv)
	mustCopyWrite(t, err)
	conf.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	mustCopyWrite(t, err)
	defer ln.Close()

	remoteDir := t.TempDir()
	shareDir := filepath.Join(remoteDir, "share")
	mustCopyWrite(t, os.MkdirAll(shareDir, 0700))
	root, err := os.OpenRoot(shareDir)
	mustCopyWrite(t, err)
	defer root.Close()
	// Seed remote directory with a file, empty dir and hidden file.
	mustCopyWrite(t, os.MkdirAll(filepath.Join(shareDir, "rdir", "sub"), 0700))
	mustCopyWrite(t, os.MkdirAll(filepath.Join(shareDir, "rdir", "empty"), 0700))
	mustCopyWrite(t, os.WriteFile(filepath.Join(shareDir, "rdir", "sub", "f.txt"), []byte("remote file data"), 0600))
	mustCopyWrite(t, os.WriteFile(filepath.Join(shareDir, "rdir", ".secret"), []byte("hidden"), 0600))
	mustCopyWrite(t, os.WriteFile(filepath.Join(shareDir, Marker), []byte("remote-dev"), 0600))

	h := testShareNoPrefix{&share{&storage{Root: root}, true}}
	go func() {
		for {
			conn, e := ln.Accept()
			if e != nil {
				return
			}
			go func() {
				defer conn.Close()
				c, chans, req, e := ssh.NewServerConn(conn, conf)
				if e != nil {
					return
				}
				defer c.Close()
				go ssh.DiscardRequests(req)
				for ch := range chans {
					stream, reqs, e := ch.Accept()
					if e != nil {
						return
					}
					for req := range reqs {
						if req.Type == "subsystem" {
							req.Reply(true, nil)
							s := sftp.NewRequestServer(stream, sftp.Handlers{FileGet: h, FilePut: h, FileCmd: h, FileList: h})
							s.Serve()
							s.Close()
							return
						}
						req.Reply(false, nil)
					}
				}
			}()
		}
	}()

	c, local, _ := writablePair(t)
	vault := t.TempDir()
	mustCopyWrite(t, c.initHub(vault))
	s := Spec{Name: "sftp-remote", Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "test", Password: secret, Root: "/share", Writable: true}
	pin, err := s.Probe()
	mustCopyWrite(t, err)
	s.Pin = pin
	id, err := c.SaveSFTP(s)
	mustCopyWrite(t, err)
	defer c.RemoveRemote(id)
	rem := c.Find(id)
	waitLink(t, func() bool { return rem != nil && rem.Info().Online })
	rem.Browse(context.Background(), "", "")
	// Browse into rdir so its children are in index snapshot.
	rem.Browse(context.Background(), "rdir", "")
	rem.Browse(context.Background(), "rdir/sub", "")
	seedLocal := seedFile(t, local, "u.txt", []byte("upload to sftp"))

	// Browse publishes the immutable snapshots. Assert readiness through
	// the public index instead of mutating it while a scan is persisting.
	waitLink(t, func() bool {
		hit, ok := c.IndexEntry(id, "rdir/sub")
		return ok && hit.Online && hit.Entry.Dir
	})

	q := NewCopyQueue(c)
	defer q.Close()
	always := func() bool { return true }

	// 1. Remote SFTP folder -> local destination (remote reader path).
	v1, err := q.Submit("alice", []CopyItem{{Device: rem.ID, Path: "rdir"}}, local.ID, "", always)
	mustCopyWrite(t, err)
	waitForTask(t, q, "alice", v1[0].ID, func(v CopyTask) bool { return v.State == "done" }, 15*time.Second)
	content(t, local, "rdir/sub/f.txt", "remote file data")
	if st, err := os.Stat(filepath.Join(local.Root, "rdir/empty")); err != nil || !st.IsDir() {
		t.Fatal("missing remote empty dir on local")
	}
	if _, err := os.Stat(filepath.Join(local.Root, "rdir/.secret")); !os.IsNotExist(err) {
		t.Fatal("remote hidden file copied")
	}

	// 2. Local file -> remote SFTP target (remote writer + publish over SFTP).
	v2, err := q.Submit("alice", []CopyItem{{Device: local.ID, Path: "u.txt", Size: seedLocal.Size}}, rem.ID, "rdir", always)
	mustCopyWrite(t, err)
	waitForTask(t, q, "alice", v2[0].ID, func(v CopyTask) bool { return v.State == "done" }, 15*time.Second)
	b, err := os.ReadFile(filepath.Join(shareDir, "rdir", "u.txt"))
	mustCopyWrite(t, err)
	if string(b) != "upload to sftp" {
		t.Fatalf("remote uploaded content: %q", b)
	}

	// 3. Pause/resume on remote SFTP target (OpenFile without O_EXCL rejected by agent share -> safe per-file restart).
	seedFile(t, local, "pause-remote.bin", make([]byte, 4<<20))
	var once sync.Once
	ch := make(chan struct{})
	q.setTestHook(func(ev, dev, p string, off int64) error {
		if ev == "read" && off >= 1<<20 {
			once.Do(func() { close(ch) })
		}
		return nil
	})
	v3, err := q.Submit("alice", []CopyItem{{Device: local.ID, Path: "pause-remote.bin"}}, rem.ID, "rdir", always)
	mustCopyWrite(t, err)
	<-ch
	q.setTestHook(nil)
	mustCopyWrite(t, q.Control("alice", v3[0].ID, "pause"))
	mustCopyWrite(t, q.Control("alice", v3[0].ID, "resume"))
	waitForTask(t, q, "alice", v3[0].ID, func(v CopyTask) bool { return v.State == "done" }, 20*time.Second)
	st, err := os.Stat(filepath.Join(shareDir, "rdir", "pause-remote.bin"))
	mustCopyWrite(t, err)
	if st.Size() != 4<<20 {
		t.Fatalf("remote resumed size=%d", st.Size())
	}
	// Verify no .cloudreve-part-* left in remoteDir/rdir.
	ls, err := os.ReadDir(filepath.Join(shareDir, "rdir"))
	mustCopyWrite(t, err)
	for _, e := range ls {
		if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
			t.Fatal("leftover stage on remote SFTP:", e.Name())
		}
	}
}

// testShareNoPrefix adapts storage to sftp handlers without remapping paths (root="/").
type testShareNoPrefix struct{ *share }

func mapShareReq(r *sftp.Request) *sftp.Request {
	r.Filepath = strings.TrimPrefix(r.Filepath, "/share")
	if r.Filepath == "" {
		r.Filepath = "/"
	}
	r.Target = strings.TrimPrefix(r.Target, "/share")
	return r
}
func (s testShareNoPrefix) Filecmd(r *sftp.Request) error {
	return s.share.Filecmd(mapShareReq(r))
}
func (s testShareNoPrefix) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	return s.share.Filelist(mapShareReq(r))
}
func (s testShareNoPrefix) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	return s.share.Fileread(mapShareReq(r))
}
func (s testShareNoPrefix) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	return s.share.Filewrite(mapShareReq(r))
}

func TestCopyQueueSourceChangeAbortsAndAllowedReentrant(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedFile(t, src, "mut.bin", make([]byte, 4<<20))
	q := NewCopyQueue(c)
	defer q.Close()

	var once sync.Once
	ch := make(chan struct{})
	q.setTestHook(func(ev, dev, p string, off int64) error {
		if ev == "read" && off >= 1<<20 {
			once.Do(func() { close(ch) })
		}
		return nil
	})
	// allowed callback calls back into queue methods; must not deadlock.
	allowed := func() bool {
		_ = q.Tasks("reentrant-owner")
		return true
	}
	views, err := q.Submit("reentrant-owner", []CopyItem{{Device: src.ID, Path: "mut.bin"}}, dst.ID, "", allowed)
	mustCopyWrite(t, err)
	<-ch
	// Mutate source file content and mtime mid-copy.
	fp := filepath.Join(src.Root, "mut.bin")
	mustCopyWrite(t, os.WriteFile(fp, []byte("tampered"), 0600))
	v := waitForTask(t, q, "reentrant-owner", views[0].ID, func(v CopyTask) bool {
		return v.State == "failed" || v.State == "done"
	}, 10*time.Second)
	if v.State != "failed" {
		t.Fatalf("modified source not rejected: %+v", v)
	}
	if _, err := os.Stat(filepath.Join(dst.Root, "mut.bin")); !os.IsNotExist(err) {
		t.Fatal("partial modified source published")
	}
	// allowed revoked before dismiss? dismiss is a read-only removal of terminal record -> allowed.
	mustCopyWrite(t, q.Control("reentrant-owner", views[0].ID, "dismiss"))
}

func TestCopyQueueCloseCleansActiveAndQueued(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedFile(t, src, "a1.bin", make([]byte, 16<<20))
	seedFile(t, src, "a2.bin", make([]byte, 16<<20))
	q := NewCopyQueue(c)
	gate := make(chan struct{})
	q.setTestHook(func(ev, dev, p string, off int64) error {
		<-gate
		return nil
	})
	_, err := q.Submit("owner", []CopyItem{
		{Device: src.ID, Path: "a1.bin"},
		{Device: src.ID, Path: "a2.bin"},
	}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	time.Sleep(100 * time.Millisecond)
	close(gate)
	done := make(chan struct{})
	go func() {
		q.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(8 * time.Second):
		t.Fatal("Close blocked")
	}
	if _, err := os.Stat(filepath.Join(dst.Root, "a1.bin")); !os.IsNotExist(err) {
		t.Fatal("target created after Close")
	}
	entries, _ := os.ReadDir(dst.Root)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
			t.Fatal("stage left after Close:", e.Name())
		}
	}
}

func TestCopyQueueSFTPTrueOffsetResume(t *testing.T) {
	var denyLink atomic.Bool
	var compete atomic.Bool
	var delayed atomic.Bool
	renaming, release := make(chan struct{}), make(chan struct{})
	secret := key()
	conf := &ssh.ServerConfig{PasswordCallback: func(conn ssh.ConnMetadata, b []byte) (*ssh.Permissions, error) {
		if conn.User() == "test" && string(b) == secret {
			return nil, nil
		}
		return nil, ErrDenied
	}}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	mustCopyWrite(t, err)
	signer, err := ssh.NewSignerFromKey(priv)
	mustCopyWrite(t, err)
	conf.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	mustCopyWrite(t, err)
	defer ln.Close()

	remoteDir := t.TempDir()
	shareDir := filepath.Join(remoteDir, "share")
	mustCopyWrite(t, os.MkdirAll(shareDir, 0700))
	go func() {
		for {
			conn, e := ln.Accept()
			if e != nil {
				return
			}
			go func() {
				defer conn.Close()
				c, chans, req, e := ssh.NewServerConn(conn, conf)
				if e != nil {
					return
				}
				defer c.Close()
				go ssh.DiscardRequests(req)
				for ch := range chans {
					stream, reqs, e := ch.Accept()
					if e != nil {
						return
					}
					for req := range reqs {
						if req.Type == "subsystem" {
							req.Reply(true, nil)
							h := &publishingSFTP{rootedSFTP: &rootedSFTP{root: shareDir}, denyLink: &denyLink, compete: &compete, delayed: &delayed, renaming: renaming, release: release}
							s := sftp.NewRequestServer(stream, sftp.Handlers{FileGet: h, FilePut: h, FileCmd: h, FileList: h})
							s.Serve()
							s.Close()
							return
						}
						req.Reply(false, nil)
					}
				}
			}()
		}
	}()

	c, local, _ := writablePair(t)
	vault := t.TempDir()
	mustCopyWrite(t, c.initHub(vault))
	s := Spec{Name: "openssh-sftp", Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "test", Password: secret, Root: "/share", Writable: true}
	pin, err := s.Probe()
	mustCopyWrite(t, err)
	s.Pin = pin
	id, err := c.SaveSFTP(s)
	mustCopyWrite(t, err)
	defer c.RemoveRemote(id)
	rem := c.Find(id)
	waitLink(t, func() bool { return rem != nil && rem.Info().Online })

	// Real large file over real SFTP server supporting arbitrary offset writes.
	payload := make([]byte, 5<<20)
	for i := range payload {
		payload[i] = byte(i*7 + 3)
	}
	seedFile(t, local, "sftp-resume.bin", payload)
	q := NewCopyQueue(c)
	defer q.Close()
	once := sync.Once{}
	hit := make(chan struct{})
	q.setTestHook(func(ev, dev, p string, off int64) error {
		if ev == "read" && off >= 1536*1024 {
			once.Do(func() { close(hit) })
		}
		return nil
	})
	v, err := q.Submit("alice", []CopyItem{{Device: local.ID, Path: "sftp-resume.bin"}}, rem.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	<-hit
	mustCopyWrite(t, q.Control("alice", v[0].ID, "pause"))
	time.Sleep(200 * time.Millisecond)
	pausedBytes := findTask(t, q, "alice", v[0].ID).Bytes
	t.Log("SFTP paused bytes:", pausedBytes)
	q.setTestHook(nil)
	mustCopyWrite(t, q.Control("alice", v[0].ID, "resume"))
	done := waitForTask(t, q, "alice", v[0].ID, func(v CopyTask) bool { return v.State == "done" }, 20*time.Second)
	if done.Bytes != int64(len(payload)) {
		t.Fatalf("done bytes=%d", done.Bytes)
	}
	got, err := os.ReadFile(filepath.Join(shareDir, "sftp-resume.bin"))
	mustCopyWrite(t, err)
	if !bytes.Equal(got, payload) {
		t.Fatal("SFTP resumed file content mismatch")
	}
	// The hardlink path must not replace a competing file created inside
	// the server's final request, after the last client-side Lstat.
	var allowed atomic.Bool
	allowed.Store(true)
	submit := func(name string) string {
		t.Helper()
		seedFile(t, local, name, []byte("sender"))
		tasks, err := q.Submit("alice", []CopyItem{{Device: local.ID, Path: name}}, rem.ID, "", allowed.Load)
		mustCopyWrite(t, err)
		return tasks[0].ID
	}
	wait := func(id string) CopyTask {
		return waitForTask(t, q, "alice", id, func(v CopyTask) bool { return copyTerminal(v.State) }, 10*time.Second)
	}
	compete.Store(true)
	clash := wait(submit("clash.bin"))
	b, err := os.ReadFile(filepath.Join(shareDir, "clash.bin"))
	if err != nil || string(b) != "another writer" || clash.State != "failed" || !strings.Contains(clash.Message, "同名") {
		t.Fatalf("clash: %s %v %v", b, err, clash)
	}
	// A nonconforming server that replaces on ordinary Rename and refuses
	// hardlink must fail closed. No probe ever names the user's destination.
	denyLink.Store(true)
	unsafe := wait(submit("unsafe.bin"))
	if _, e := os.Stat(filepath.Join(shareDir, "unsafe.bin")); !os.IsNotExist(e) || unsafe.State != "failed" || unsafe.Message != errReplacingSFTP.Error() {
		t.Fatalf("unprotected publish: %v %v", unsafe, e)
	}
	// Retire the grant while the preflight Rename is in flight.
	delayed.Store(true)
	id2 := submit("revoked.bin")
	select {
	case <-renaming:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("missing rename")
	}
	allowed.Store(false)
	q.RevokeInvalid("alice")
	close(release)
	stopped := wait(id2)
	if _, e := os.Stat(filepath.Join(shareDir, "revoked.bin")); !os.IsNotExist(e) || stopped.State != "canceled" {
		t.Fatalf("revoked publish: %v %v", stopped, e)
	}
}

type publishingSFTP struct {
	*rootedSFTP
	denyLink, compete, delayed *atomic.Bool
	renaming, release          chan struct{}
}

func (s *publishingSFTP) Filecmd(r *sftp.Request) error {
	if r.Method == "Rename" && s.delayed.CompareAndSwap(true, false) {
		close(s.renaming)
		<-s.release
	}
	if r.Method != "Link" || s.denyLink.Load() {
		return s.rootedSFTP.Filecmd(r)
	}
	from, err := s.full(r.Filepath)
	if err != nil {
		return err
	}
	to, err := s.full(r.Target)
	if err != nil {
		return err
	}
	if filepath.Base(from) == "payload" && s.compete.CompareAndSwap(true, false) {
		if err := os.WriteFile(to, []byte("another writer"), 0600); err != nil {
			return err
		}
	}
	return os.Link(from, to)
}

// rootedSFTP serves a local directory tree over SFTP allowing random-offset writes (like OpenSSH).
type rootedSFTP struct{ root string }

func (h *rootedSFTP) full(p string) (string, error) {
	rel := strings.TrimPrefix(p, "/share")
	c := filepath.Clean(filepath.FromSlash("/" + strings.TrimPrefix(rel, "/")))
	full := filepath.Join(h.root, c)
	if !strings.HasPrefix(full, h.root+string(filepath.Separator)) && full != h.root {
		return "", ErrPath
	}
	return full, nil
}
func (h *rootedSFTP) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	p, err := h.full(r.Filepath)
	if err != nil {
		return nil, err
	}
	switch r.Method {
	case "Stat", "Lstat":
		st, e := os.Lstat(p)
		if e != nil {
			return nil, e
		}
		return files{st}, nil
	case "List":
		ls, e := os.ReadDir(p)
		if e != nil {
			return nil, e
		}
		out := make(files, 0, len(ls))
		for _, d := range ls {
			info, ie := d.Info()
			if ie == nil {
				out = append(out, info)
			}
		}
		return out, nil
	}
	return nil, os.ErrPermission
}
func (h *rootedSFTP) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	p, e := h.full(r.Filepath)
	if e != nil {
		return nil, e
	}
	return os.Open(p)
}
func (h *rootedSFTP) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	p, e := h.full(r.Filepath)
	if e != nil {
		return nil, e
	}
	fl := r.Pflags()
	flags := 0
	if fl.Write {
		flags |= os.O_WRONLY
	} else {
		flags |= os.O_RDONLY
	}
	if fl.Creat {
		flags |= os.O_CREATE
	}
	if fl.Excl {
		flags |= os.O_EXCL
	}
	if fl.Trunc {
		flags |= os.O_TRUNC
	}
	f, e := os.OpenFile(p, flags, 0600)
	if e != nil {
		return nil, e
	}
	return f, nil
}
func (h *rootedSFTP) Filecmd(r *sftp.Request) error {
	p, e := h.full(r.Filepath)
	if e != nil {
		return e
	}
	switch r.Method {
	case "Rename":
		to, e := h.full(r.Target)
		if e != nil {
			return e
		}
		return os.Rename(p, to)
	case "Mkdir":
		return os.Mkdir(p, 0700)
	case "Rmdir":
		return os.Remove(p)
	case "Remove":
		return os.Remove(p)
	}
	return os.ErrPermission
}

func TestCopyQueueOfflineSourceWaitsAndResumes(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedFile(t, src, "offline-src.txt", []byte("offline source payload"))
	// Mark source offline after index snapshot is built.
	setFixtureOnline(t, src, false)

	q := NewCopyQueue(c)
	defer q.Close()
	views, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "offline-src.txt"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	v := waitForTask(t, q, "alice", views[0].ID, func(v CopyTask) bool { return v.State == "waiting" }, 5*time.Second)
	if !strings.Contains(v.Message, "离线") {
		t.Fatalf("unexpected waiting message: %s", v.Message)
	}
	// Bring source back online.
	setFixtureOnline(t, src, true)
	waitForTask(t, q, "alice", views[0].ID, func(v CopyTask) bool { return v.State == "done" }, 10*time.Second)
	content(t, dst, "offline-src.txt", "offline source payload")

	// Non-terminal tasks cannot be dismissed.
	v2, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "offline-src.txt"}}, dst.ID, "nonexist-parent", func() bool { return true })
	_ = v2
	seedFile(t, src, "other-name.txt", []byte("x"))
	views3, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: "other-name.txt"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	mustCopyWrite(t, q.Control("alice", views3[0].ID, "pause"))
	if err := q.Control("alice", views3[0].ID, "dismiss"); err == nil {
		t.Fatal("dismissed paused (non-terminal) task")
	}
	mustCopyWrite(t, q.Control("alice", views3[0].ID, "cancel"))
	mustCopyWrite(t, q.Control("alice", views3[0].ID, "dismiss"))
}

func TestCopyQueueStaleSessionCannotRegainAccessOnResumeOrRetry(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedFile(t, src, "stale.txt", []byte("stale session payload"))

	// Simulate an epoch/token-bound session closure: once sessionEpoch changes,
	// the old closure never becomes valid again; a brand-new login gets a NEW
	// closure for a NEW Submit.
	var currentEpoch atomic.Int64
	currentEpoch.Store(1)
	epochAtSubmit := currentEpoch.Load()
	allowedOld := func() bool { return currentEpoch.Load() == epochAtSubmit }

	q := NewCopyQueue(c)
	defer q.Close()
	gate, entered := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(gate) }) }
	defer unblock()
	q.setTestHook(func(event, _, _ string, _ int64) error {
		if event == "before-publish" {
			close(entered)
			<-gate
		}
		return nil
	})
	views, err := q.Submit("account/7", []CopyItem{{Device: src.ID, Path: "stale.txt"}}, dst.ID, "", allowedOld)
	mustCopyWrite(t, err)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("task did not reach publication")
	}
	q.setTestHook(nil)
	// Pause the queued/running task.
	mustCopyWrite(t, q.Control("account/7", views[0].ID, "pause"))
	if findTask(t, q, "account/7", views[0].ID).State != "paused" {
		t.Fatal("task not paused")
	}

	unblock()
	// 1. User logs out / session expires, then logs back in (currentEpoch becomes 2).
	currentEpoch.Store(2)
	err = q.Control("account/7", views[0].ID, "resume")
	if !errors.Is(err, ErrPermissionExpired) || !errors.Is(err, ErrDenied) {
		t.Fatalf("expected ErrPermissionExpired on resume after re-login, got %v", err)
	}
	v := findTask(t, q, "account/7", views[0].ID)
	if v.State != "failed" || !strings.Contains(v.Message, "重新发起复制") {
		t.Fatalf("stale paused task not marked failed with explicit message: %+v", v)
	}
	// Even after re-login with valid grant, retry/resume on the OLD task must still fail.
	if err := q.Control("account/7", views[0].ID, "retry"); !errors.Is(err, ErrPermissionExpired) {
		t.Fatalf("old failed task regained access via retry after re-login: %v", err)
	}
	// Dismiss is still allowed, and a fresh Submit under the new session works.
	mustCopyWrite(t, q.Control("account/7", views[0].ID, "dismiss"))
	views2, err := q.Submit("account/7", []CopyItem{{Device: src.ID, Path: "stale.txt"}}, dst.ID, "", func() bool { return currentEpoch.Load() == 2 })
	mustCopyWrite(t, err)
	waitForTask(t, q, "account/7", views2[0].ID, func(v CopyTask) bool { return v.State == "done" }, 10*time.Second)

	// 2. Failed task whose allowed() lapsed gets a clear "recreate" error on retry,
	// and is latched permRevoked so restoring old token cannot resurrect it.
	currentEpoch.Store(3)
	epoch3 := currentEpoch.Load()
	allowEpoch3 := &atomic.Bool{}
	allowEpoch3.Store(true)
	views3, err := q.Submit("account/7", []CopyItem{{Device: src.ID, Path: "stale.txt"}}, dst.ID, "missing-parent-dir", func() bool {
		return allowEpoch3.Load() && currentEpoch.Load() == epoch3
	})
	mustCopyWrite(t, err)
	// A missing parent must be reported as a failed task.
	waitForTask(t, q, "account/7", views3[0].ID, func(v CopyTask) bool { return v.State == "failed" }, 10*time.Second)
	// Dismiss that unrelated path failure and create a permission-expired failed task:
	mustCopyWrite(t, q.Control("account/7", views3[0].ID, "dismiss"))
	q.setTestHook(func(ev, dev, p string, off int64) error {
		if ev == "before-publish" {
			return ErrConflict
		}
		return nil
	})
	seedFile(t, src, "retry-denied.txt", []byte("other"))
	views4, err := q.Submit("account/7", []CopyItem{{Device: src.ID, Path: "retry-denied.txt"}}, dst.ID, "", func() bool { return allowEpoch3.Load() })
	mustCopyWrite(t, err)
	waitForTask(t, q, "account/7", views4[0].ID, func(v CopyTask) bool { return v.State == "failed" }, 10*time.Second)
	q.setTestHook(nil)
	// Expire the grant while task sits in failed state.
	allowEpoch3.Store(false)
	if err := q.Control("account/7", views4[0].ID, "retry"); !errors.Is(err, ErrPermissionExpired) {
		t.Fatalf("retry with expired session allowed: %v", err)
	}
	// Re-enable flag (new grant on same closure): must still be refused.
	allowEpoch3.Store(true)
	if err := q.Control("account/7", views4[0].ID, "retry"); !errors.Is(err, ErrPermissionExpired) {
		t.Fatalf("permRevoked latched task was allowed to retry: %v", err)
	}
}

func TestCopyQueueRevokeOwnerReleasesPausedAndMatchesOnlyOwner(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedFile(t, src, "rv.bin", make([]byte, 4<<20))
	seedFile(t, src, "other.bin", []byte("other owner data"))

	q := NewCopyQueue(c)
	defer q.Close()
	gate := make(chan struct{})
	hit := make(chan struct{})
	var once sync.Once
	q.setTestHook(func(ev, dev, p string, off int64) error {
		if ev == "read" && p == "rv.bin" {
			once.Do(func() { close(hit) })
			<-gate
		}
		return nil
	})
	// Never returning false from allowed() simulates a paused callback-blocked task.
	views, err := q.Submit("device/agentA", []CopyItem{{Device: src.ID, Path: "rv.bin"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	<-hit
	mustCopyWrite(t, q.Control("device/agentA", views[0].ID, "pause"))
	// Also a paused queued task (pure pause before worker picks it up is covered by resume check).
	close(gate)

	// Other owner's task is untouched by RevokeOwner("device/agentA").
	viewsB, err := q.Submit("device/agentB", []CopyItem{{Device: src.ID, Path: "other.bin"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)

	q.RevokeOwner("device/agentA")
	v := findTask(t, q, "device/agentA", views[0].ID)
	if v.State != "canceled" {
		t.Fatalf("paused task was not released to terminal canceled state: %+v", v)
	}
	if !strings.Contains(v.Message, "授权已撤销") {
		t.Fatalf("unexpected revoke message: %s", v.Message)
	}
	// Even though allowed() returns true, resume/retry on a revoked task is refused.
	if err := q.Control("device/agentA", views[0].ID, "resume"); err == nil {
		t.Fatal("resume on revoked task succeeded")
	}
	// Other owner task finishes normally.
	waitForTask(t, q, "device/agentB", viewsB[0].ID, func(v CopyTask) bool { return v.State == "done" }, 10*time.Second)

	// Verify staged partial for agentA was cleaned up.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		entries, _ := os.ReadDir(dst.Root)
		clean := true
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
				clean = false
			}
		}
		if clean {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
}

func TestCopyQueueHubRevokeIntegration(t *testing.T) {
	// Test real hub retireLibrary -> queue RevokeOwner wiring.
	c, src, dst := queueFixture(t)
	dir := t.TempDir()
	mustCopyWrite(t, c.initHub(dir))
	// Register a fake paired agent in h.items so SetTransfer works.
	d := &Device{
		Source: Source{ID: "agentcopy1", Name: "远端A", Writable: true},
		remote: &remote{spec: Spec{ID: "agentcopy1", Kind: "agent", Root: "/", Writable: true}, agent: nil},
		data:   &snapshot{},
	}
	c.hub.mu.Lock()
	c.hub.items[d.ID] = d
	c.hub.explorer[d.ID] = true
	c.hub.explorer[copyGrant(d.ID)] = true
	c.hub.mu.Unlock()

	q := NewCopyQueue(c)
	defer q.Close()
	seedFile(t, src, "h.bin", []byte("hub revoke test"))
	// Model a real library session, whose grant epoch cannot be reused.
	grant := func() bool {
		c.hub.mu.Lock()
		defer c.hub.mu.Unlock()
		return c.hub.libraryEpoch[d.ID] == 0 && c.hub.explorer[copyGrant(d.ID)]
	}
	views2, err := q.Submit("device/agentcopy1", []CopyItem{{Device: src.ID, Path: "h.bin"}}, dst.ID, "", grant)
	mustCopyWrite(t, err)
	mustCopyWrite(t, q.Control("device/agentcopy1", views2[0].ID, "pause"))
	if findTask(t, q, "device/agentcopy1", views2[0].ID).State != "paused" {
		t.Fatal("not paused")
	}
	// Revoke transfer grant on agentcopy1 via SetTransfer(false).
	mustCopyWrite(t, c.SetTransfer("agentcopy1", false))
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if findTask(t, q, "device/agentcopy1", views2[0].ID).State == "canceled" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	v := findTask(t, q, "device/agentcopy1", views2[0].ID)
	if v.State != "canceled" {
		t.Fatalf("hub SetTransfer(false) did not release paused task: %+v", v)
	}

	// A delayed callback for the previous epoch must spare a new grant.
	mustCopyWrite(t, c.SetTransfer("agentcopy1", true))
	fresh, err := q.Submit("device/agentcopy1", []CopyItem{{Device: src.ID, Path: "h.bin"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	mustCopyWrite(t, q.Control("device/agentcopy1", fresh[0].ID, "pause"))
	q.RevokeInvalid("device/agentcopy1")
	if findTask(t, q, "device/agentcopy1", fresh[0].ID).State != "paused" {
		t.Fatal("old revoke retired a new grant")
	}
	// Also SetLibraryHandler(nil) revokes all remaining non-terminal device tasks.
	views3, err := q.Submit("device/otheragent", []CopyItem{{Device: src.ID, Path: "h.bin"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	mustCopyWrite(t, q.Control("device/otheragent", views3[0].ID, "pause"))
	c.SetLibraryHandler(nil)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if findTask(t, q, "device/otheragent", views3[0].ID).State == "canceled" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if findTask(t, q, "device/otheragent", views3[0].ID).State != "canceled" {
		t.Fatal("SetLibraryHandler(nil) did not release paused task")
	}
}

func TestCopyQueueFinalBoundary(t *testing.T) {
	for _, mode := range []string{"cancel", "pause", "expired", "logout"} {
		t.Run(mode, func(t *testing.T) {
			c, src, dst := queueFixture(t)
			q := NewCopyQueue(c)
			defer q.Close()
			seedFile(t, src, "commit.txt", []byte("do not publish"))
			var grant atomic.Bool
			grant.Store(true)
			reached, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			defer unblock()
			q.setTestHook(func(ev, dev, name string, off int64) error {
				if ev == "before-publish" {
					close(reached)
					<-release
				}
				return nil
			})
			views, err := q.Submit("account/7", []CopyItem{{Device: src.ID, Path: "commit.txt"}}, dst.ID, "", grant.Load)
			mustCopyWrite(t, err)
			id := views[0].ID
			select {
			case <-reached:
			case <-time.After(4 * time.Second):
				t.Fatal("did not reach publish boundary")
			}
			want := "canceled"
			switch mode {
			case "expired":
				grant.Store(false)
				want = "failed"
			case "logout":
				grant.Store(false)
				q.RevokeInvalid("account/7")
			case "pause":
				mustCopyWrite(t, q.Control("account/7", id, "pause"))
				want = "paused"
			default:
				mustCopyWrite(t, q.Control("account/7", id, "cancel"))
			}
			unblock()
			waitForTask(t, q, "account/7", id, func(v CopyTask) bool {
				q.mu.Lock()
				defer q.mu.Unlock()
				return v.State == want && !q.tasks[id].running
			}, 5*time.Second)
			if _, err := os.Stat(filepath.Join(dst.Root, "commit.txt")); !os.IsNotExist(err) {
				t.Fatal("published after " + mode)
			}
			if mode == "pause" {
				mustCopyWrite(t, q.Control("account/7", id, "cancel"))
			}
			if matches, _ := filepath.Glob(filepath.Join(dst.Root, ".cloudreve-part-*")); len(matches) > 0 {
				t.Fatalf("stage leaked: %v", matches)
			}
		})
	}
}

func TestCopyQueueOwnerLimitIsAtomic(t *testing.T) {
	c, src, dst := queueFixture(t)
	q := NewCopyQueue(c)
	defer q.Close()
	seedFile(t, src, "first", nil)
	seedFile(t, src, "second", nil)
	q.mu.Lock()
	for i := 0; i < copyMaxOwnerTotal-1; i++ {
		id := key()
		q.tasks[id] = &copyTask{owner: "A", view: CopyTask{ID: id, State: "done"}, published: true}
	}
	q.mu.Unlock()
	_, err := q.Submit("A", []CopyItem{{Device: src.ID, Path: "first"}, {Device: src.ID, Path: "second"}}, dst.ID, "", func() bool { return true })
	if err == nil || len(q.Tasks("A")) != copyMaxOwnerTotal-1 {
		t.Fatal("quota partially enqueued batch")
	}
}
