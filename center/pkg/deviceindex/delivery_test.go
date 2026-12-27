package deviceindex

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var testGrant = DeliveryGrant{Owner: "account/135", Proof: "test-session-fingerprint"}

func deliveryFixture(t *testing.T) (*Catalog, *Device, *Device, func() *CopyQueue, *atomic.Bool) {
	t.Helper()
	c, src, dst := queueFixture(t)
	must(t, c.initHub(t.TempDir()))
	var authorized atomic.Bool
	authorized.Store(true)
	open := func() *CopyQueue {
		t.Helper()
		q := NewCopyQueue(c)
		t.Cleanup(q.Close)
		must(t, q.EnableDeliveries(func(owner, node, proof string) bool {
			return authorized.Load() && (DeliveryGrant{owner, node, proof}) == testGrant
		}))
		return q
	}
	return c, src, dst, open, &authorized
}

func setFixtureOnline(t *testing.T, d *Device, online bool) {
	t.Helper()
	// An offline receiver must also fail a real, non-recursive marker probe.
	// Merely flipping the flag simulates a mounted drive coming back online.
	a := filepath.Join(d.Root, Marker)
	b := a + ".offline"
	if online {
		a, b = b, a
	}
	must(t, os.Rename(a, b))
	d.mu.Lock()
	d.online = online
	d.mu.Unlock()
}
func waitDelivery(t *testing.T, q *CopyQueue, id, state string) CopyTask {
	t.Helper()
	v := waitForTask(t, q, testGrant.Owner, id, func(v CopyTask) bool { return v.State == state || copyTerminal(v.State) }, 10*time.Second)
	if !v.Delivery || v.State != state {
		t.Fatalf("expected %s, got %+v", state, v)
	}
	return v
}
func testUpload(t *testing.T, q *CopyQueue, d *Device, name string, data []byte) string {
	t.Helper()
	r, err := q.StartDelivery(testGrant, DeliveryRequest{Nonce: key(), To: d.ID, Files: []DeliveryFile{{Path: name, Size: int64(len(data))}}})
	must(t, err)
	for off := 0; off < len(data); off += deliveryChunk {
		_, err = q.AppendDelivery(testGrant, r.ID, int64(off), data[off:min(off+deliveryChunk, len(data))])
		must(t, err)
	}
	_, err = q.SealDelivery(testGrant, r.ID)
	must(t, err)
	return r.ID
}

func TestDeliveryOfflineResumeEncryptedAndIdempotent(t *testing.T) {
	_, _, dst, open, _ := deliveryFixture(t)
	setFixtureOnline(t, dst, false)
	q := open()
	data := bytes.Repeat([]byte("confidential-bytes-a17e"), 75000)
	req := DeliveryRequest{Nonce: key(), To: dst.ID, Files: []DeliveryFile{
		{Path: "project/empty", Dir: true}, {Path: "project/海.doc", Size: 100}, {Path: "project/d/film.mov", Size: int64(len(data) - 100)}, {Path: "project/zero"}}}
	r, err := q.StartDelivery(testGrant, req)
	must(t, err)
	if r.Sealed || r.Offset != 0 || len(q.Tasks(testGrant.Owner)) != 0 {
		t.Fatal(r)
	}
	blob := filepath.Join(q.out.disk.dir, r.ID+".bin")
	job := filepath.Join(q.out.disk.dir, r.ID+".job")
	if _, err = q.SealDelivery(testGrant, r.ID); err == nil {
		t.Fatal("premature seal")
	}
	part := data[:deliveryChunk]
	for i := 0; i < 2; i++ {
		repl, err := q.AppendDelivery(testGrant, r.ID, 0, part)
		must(t, err)
		if repl.Digest != chunkDigest(part) || repl.Offset != int64(len(part)) {
			t.Fatal(repl)
		}
	}
	if _, err = q.AppendDelivery(testGrant, r.ID, 0, []byte("wrong")); err == nil {
		t.Fatal("accepted conflicting replay")
	}
	for _, file := range []string{job, blob} {
		b, err := os.ReadFile(file)
		must(t, err)
		for _, s := range []string{testGrant.Proof, "project/", "film.mov", "confidential-bytes"} {
			if bytes.Contains(b, []byte(s)) {
				t.Fatal("cleartext on disk")
			}
		}
	}
	q.Close()
	f, err := os.OpenFile(blob, os.O_APPEND|os.O_WRONLY, 0)
	must(t, err)
	_, err = f.Write([]byte{0, 0})
	must(t, err)
	must(t, f.Close())
	q = open()
	again, err := q.StartDelivery(testGrant, req)
	must(t, err)
	if again.ID != r.ID || again.Offset != deliveryChunk {
		t.Fatal(again)
	}
	check, err := q.VerifyDeliveryChunk(testGrant, r.ID, 0, len(part))
	must(t, err)
	if check.Digest != chunkDigest(part) || check.Offset != again.Offset || check.Sealed {
		t.Fatal(check)
	}
	for _, wrong := range [][2]int{{-1, 1}, {1, 1}, {0, 0}, {0, len(part) - 1}, {0, len(part) + 1}, {len(part), 1}} {
		if _, e := q.VerifyDeliveryChunk(testGrant, r.ID, int64(wrong[0]), wrong[1]); e == nil {
			t.Fatal("invalid verification range", wrong)
		}
	}
	other := testGrant
	other.Owner += "-other"
	if wrong, e := q.VerifyDeliveryChunk(other, r.ID, 0, len(part)); e == nil || wrong.Digest != "" {
		t.Fatal("verification outside original grant")
	}
	for i := deliveryChunk; i < len(data); i += deliveryChunk {
		_, err = q.AppendDelivery(testGrant, r.ID, int64(i), data[i:min(i+deliveryChunk, len(data))])
		must(t, err)
	}
	for i := 0; i < 2; i++ {
		receipt, err := q.SealDelivery(testGrant, r.ID)
		must(t, err)
		if !receipt.Sealed {
			t.Fatal("seal not acknowledged")
		}
	}
	waitDelivery(t, q, r.ID, "waiting")
	must(t, q.Control(testGrant.Owner, r.ID, "pause"))
	q.Close()
	q = open()
	waitDelivery(t, q, r.ID, "paused")
	setFixtureOnline(t, dst, true)
	must(t, q.Control(testGrant.Owner, r.ID, "resume"))
	v := waitDelivery(t, q, r.ID, "done")
	if v.Bytes != int64(len(data)) || v.Completed != 3 || v.Total != v.Bytes {
		t.Fatal(v)
	}
	for p, want := range map[string][]byte{"海.doc": data[:100], "d/film.mov": data[100:], "zero": {}} {
		got, e := os.ReadFile(filepath.Join(dst.Root, "project", p))
		must(t, e)
		if !bytes.Equal(got, want) {
			t.Fatal("wrong data", p)
		}
	}
	if st, e := os.Stat(filepath.Join(dst.Root, "project/empty")); e != nil || !st.IsDir() {
		t.Fatal("lost empty folder")
	}
	if _, e := os.Stat(blob); !os.IsNotExist(e) {
		t.Fatal("payload retained")
	}
	q.Close()
	q = open()
	waitDelivery(t, q, r.ID, "done")
	must(t, q.Control(testGrant.Owner, r.ID, "dismiss"))
	q.Close()
	q = open()
	again, err = q.StartDelivery(testGrant, req)
	must(t, err)
	if again.ID != r.ID || !again.Sealed || len(q.Tasks(testGrant.Owner)) != 0 {
		t.Fatal("duplicate receipt", again)
	}
}

func TestDeliveryOfflineReferenceRestartDoesNotStarveOthers(t *testing.T) {
	_, src, dst, open, _ := deliveryFixture(t)
	q := open()
	setFixtureOnline(t, dst, false)
	expected := []byte("新文件")
	ids := []string{}
	for i := 0; i < copyWorkerCount+3; i++ {
		name := "f" + itoa(i) + ".bin"
		seedFile(t, src, name, expected)
		r, err := q.StartDelivery(testGrant, DeliveryRequest{Nonce: key(), To: dst.ID, Items: []CopyItem{{Device: src.ID, Path: name}}})
		must(t, err)
		ids = append(ids, r.ID)
	}
	for _, id := range ids {
		waitDelivery(t, q, id, "waiting")
	}
	id := testUpload(t, q, src, "receive.txt", expected)
	waitDelivery(t, q, id, "done")
	q.Close()
	q = open()
	for _, id := range ids {
		waitDelivery(t, q, id, "waiting")
	}
	setFixtureOnline(t, dst, true)
	for _, id := range ids {
		v := waitDelivery(t, q, id, "done")
		got, err := os.ReadFile(filepath.Join(dst.Root, v.Name))
		must(t, err)
		if !bytes.Equal(got, expected) {
			t.Fatal("wrong reference")
		}
	}
}

func TestDeliveryNoOverwriteCancelTamperAndRevoke(t *testing.T) {
	_, _, dst, open, auth := deliveryFixture(t)
	q := open()
	seedFile(t, dst, "notes", []byte("old"))
	id := testUpload(t, q, dst, "notes", []byte("new"))
	if v := waitDelivery(t, q, id, "failed"); !strings.Contains(v.Message, "同名") {
		t.Fatal(v)
	}
	old, err := os.ReadFile(filepath.Join(dst.Root, "notes"))
	must(t, err)
	if string(old) != "old" {
		t.Fatal("overwritten")
	}
	setFixtureOnline(t, dst, false)
	canceled := testUpload(t, q, dst, "cancel.dat", []byte("will cancel"))
	waitDelivery(t, q, canceled, "waiting")
	if err := q.Control("account/other", canceled, "cancel"); !errors.Is(err, ErrDenied) {
		t.Fatal("cross-user cancel")
	}
	must(t, q.Control(testGrant.Owner, canceled, "cancel"))
	corrupt := testUpload(t, q, dst, "corrupt.dat", bytes.Repeat([]byte{1}, 900000))
	waitDelivery(t, q, corrupt, "waiting")
	f, err := os.OpenFile(filepath.Join(q.out.disk.dir, corrupt+".bin"), os.O_RDWR, 0)
	must(t, err)
	var one [1]byte
	_, err = f.ReadAt(one[:], 200)
	must(t, err)
	one[0] ^= 1
	_, err = f.WriteAt(one[:], 200)
	must(t, err)
	must(t, f.Close())
	setFixtureOnline(t, dst, true)
	waitDelivery(t, q, corrupt, "failed")
	setFixtureOnline(t, dst, false)
	revoked := testUpload(t, q, dst, "revoked.dat", []byte("secret"))
	waitDelivery(t, q, revoked, "waiting")
	pending, err := q.StartDelivery(testGrant, DeliveryRequest{Nonce: key(), To: dst.ID, Files: []DeliveryFile{{Path: "new"}}})
	must(t, err)
	auth.Store(false)
	q.RevokeInvalid(testGrant.Owner)
	auth.Store(true)
	q.Close()
	setFixtureOnline(t, dst, true)
	q = open()
	waitDelivery(t, q, revoked, "canceled")
	if _, e := q.SealDelivery(testGrant, pending.ID); e == nil {
		t.Fatal("resurrected pending")
	}
	for _, name := range []string{"cancel.dat", "corrupt.dat", "revoked.dat"} {
		if _, e := os.Stat(filepath.Join(dst.Root, name)); !os.IsNotExist(e) {
			t.Fatal(name, "published unexpectedly")
		}
	}
}

func TestDeliveryConcurrentNonceAndAbort(t *testing.T) {
	_, _, dst, open, _ := deliveryFixture(t)
	q := open()
	req := DeliveryRequest{To: dst.ID, Nonce: key(), Files: []DeliveryFile{{Path: "zero"}}}
	ch := make(chan string, 10)
	var wg sync.WaitGroup
	for range cap(ch) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := q.StartDelivery(testGrant, req)
			if err != nil {
				t.Error(err)
			}
			ch <- r.ID
		}()
	}
	wg.Wait()
	close(ch)
	first := <-ch
	for other := range ch {
		if first != other {
			t.Fatal("duplicated")
		}
	}
	req.Files = []DeliveryFile{{Path: "another"}}
	if _, err := q.StartDelivery(testGrant, req); err == nil {
		t.Fatal("reused nonce for different file")
	}
	must(t, q.AbortDelivery(testGrant, first))
	if _, err := q.SealDelivery(testGrant, first); err == nil {
		t.Fatal("sealed aborted upload")
	}
	if len(q.Tasks(testGrant.Owner)) != 0 {
		t.Fatal("unsealed uploads leaked")
	}
}
func TestDeliveryUnsafeLayouts(t *testing.T) {
	file := func(p string) DeliveryFile { return DeliveryFile{Path: p, Size: 1} }
	for _, files := range [][]DeliveryFile{{file("../a")}, {file("x/.private")}, {file("/a")}, {file("a"), file("a/b")}, {file("a/b"), file("a/B")}, {file("a/b"), file("c")}, {file("a/b"), file("a/b")}, {{Path: "folder", Dir: true, Size: 1}}, {{Path: "file", Size: -1}}, {{Path: "file", Size: deliveryMaxBytes + 1}}} {
		if _, err := layoutDelivery(files, time.Now()); err == nil {
			t.Fatalf("unsafe %+v", files)
		}
	}
}

func TestDeliveryUnknownOrReadOnlyDestinations(t *testing.T) {
	_, src, dst, open, _ := deliveryFixture(t)
	seedDir(t, src, "folder")
	dst.Writable = false
	must(t, dst.Refresh(context.Background()))
	q := open()
	for _, req := range []DeliveryRequest{
		{Nonce: key(), To: src.ID, Target: "folder", Items: []CopyItem{{Device: src.ID, Path: "folder"}}},
		{Nonce: key(), To: dst.ID, Files: []DeliveryFile{{Path: "foo"}}},
		{Nonce: key(), To: src.ID, Target: "notfound", Files: []DeliveryFile{{Path: "foo"}}},
	} {
		if _, err := q.StartDelivery(testGrant, req); err == nil {
			t.Fatal(req)
		}
	}
}
