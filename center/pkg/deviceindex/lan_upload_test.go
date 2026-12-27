package deviceindex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// Exercise the actual native library framing, certificate pin, second link
// connection, data sockets, control replies and the ordinary publish worker.
func TestLANLocalUploadAndRelayRecovery(t *testing.T) {
	lanLoopback(t)
	base := loadTestBaseDir(t)
	c := loadTestStartHub(t, base)
	a, _, l := pairedLAN(t, c, base, "desktop")
	b, dst, _ := pairedLAN(t, c, base, "inbox")
	must(t, c.SetExplorer(a.ID, true))
	must(t, c.SetTransfer(a.ID, true))
	q := NewCopyQueue(c)
	defer q.Close()
	must(t, q.EnableDeliveries(func(string, string, string) bool { return false }))
	g, err := c.DeliveryDeviceGrant(a.ID)
	must(t, err)
	var relayed atomic.Int64
	c.SetLibraryHandler(func(ctx context.Context, peer LibraryPeer, session string, payload json.RawMessage) LibraryReply {
		var r struct {
			Op, Nonce, To, ID, Target, Q string
			Offset                       int64
			Body                         []byte
			Files                        []DeliveryFile
		}
		if !peer.CanCopy() || peer.ID != a.ID || session != "" || json.Unmarshal(payload, &r) != nil {
			return LibraryReply{Status: 403}
		}
		var val any
		var err error
		switch r.Op {
		case "sendStart":
			start, e := q.StartDelivery(g, DeliveryRequest{Nonce: r.Nonce, To: r.To, Target: r.Target, Files: r.Files})
			start.Direct = q.CanDirect(g, start.ID)
			val, err = start, e
		case "lanOffer":
			val, err = q.DirectOffer(ctx, g, r.ID)
		case "lanSeal":
			val, err = q.DirectSeal(ctx, g, r.ID, r.Nonce, r.Q)
		case "sendChunk":
			relayed.Add(int64(len(r.Body)))
			val, err = q.AppendDelivery(g, r.ID, r.Offset, r.Body)
		case "sendSeal":
			val, err = q.SealDelivery(g, r.ID)
		case "sendAbort":
			err = q.AbortDelivery(g, r.ID)
		default:
			return LibraryReply{Status: 400}
		}
		if err != nil {
			if errors.Is(err, ErrDenied) {
				return LibraryReply{Status: 403, Error: err.Error()}
			}
			return LibraryReply{Status: 400, Error: err.Error()}
		}
		data, _ := json.Marshal(val)
		return LibraryReply{Status: 200, Data: data}
	})
	type request = map[string]any
	call := func(req request, want int) DeliveryReceipt {
		t.Helper()
		raw, e := json.Marshal(req)
		must(t, e)
		result, e := l.Library(context.Background(), "", raw)
		must(t, e)
		if result.Status != want {
			t.Fatalf("unexpected %s reply %d: %s", req["op"], result.Status, result.Error)
		}
		var receipt DeliveryReceipt
		if want == 200 {
			must(t, json.Unmarshal(result.Data, &receipt))
		}
		return receipt
	}
	send := func(id string, pos int, b []byte, want int) {
		t.Helper()
		r := call(request{"op": "sendChunk", "id": id, "body": b, "offset": pos}, want)
		if want == 200 && (r.Digest != chunkDigest(b) || r.Offset != int64(pos+len(b))) {
			t.Fatal("chunk acknowledgement", r)
		}
	}
	data := bytes.Repeat([]byte("已验证的正文"), 165984)
	start := request{"op": "sendStart", "nonce": key(), "to": b.ID, "files": []DeliveryFile{
		{Path: "test/empty", Dir: true}, {Path: "test/first.txt", Size: 7}, {Path: "test/empty.bin"}, {Path: "test/sub/binary", Size: int64(len(data) - 7)}, {Path: "test/sub/last"}}}
	r := call(start, 200)
	if !r.Direct || r.Offset != 0 {
		t.Fatal("no LAN option", r)
	}
	for pos := 0; pos < len(data); pos += lanChunk {
		send(r.ID, pos, data[pos:min(pos+lanChunk, len(data))], 200)
	}
	if relayed.Load() != 0 {
		t.Fatalf("center saw %d bytes", relayed.Load())
	}
	st, e := os.Stat(filepath.Join(q.out.disk.dir, r.ID+".bin"))
	must(t, e)
	if st.Size() != 0 {
		t.Fatal("plaintext passed through spool")
	}
	if _, err := os.Stat(filepath.Join(dst, "test")); !os.IsNotExist(err) {
		t.Fatal("published before seal")
	}
	if !call(request{"op": "sendSeal", "id": r.ID}, 200).Sealed {
		t.Fatal("not sealed")
	}
	if got := call(start, 200); !got.Sealed || got.ID != r.ID {
		t.Fatal("lost commit must be idempotent")
	}
	done := func(id, route string) {
		t.Helper()
		v := waitForTask(t, q, g.Owner, id, func(v CopyTask) bool { return copyTerminal(v.State) }, 10*time.Second)
		if v.State != "done" || v.Route != route {
			t.Fatal(v)
		}
	}
	done(r.ID, "lan")
	for file, want := range map[string][]byte{"first.txt": data[:7], "empty.bin": nil, "sub/binary": data[7:], "sub/last": nil} {
		got, e := os.ReadFile(filepath.Join(dst, "test", file))
		must(t, e)
		if !bytes.Equal(got, want) {
			t.Fatal("wrong content", file)
		}
	}
	// Interrupt a direct transfer. The same nonce must work through the center.
	start = request{"op": "sendStart", "nonce": key(), "to": b.ID, "files": []DeliveryFile{{Path: "recovered.dat", Size: int64(len(data))}}}
	r = call(start, 200)
	send(r.ID, 0, data[:lanChunk], 200)
	k := l.uploadKey("", r.ID)
	raw, ok := lanUploads.Load(k)
	if !ok {
		t.Fatal("no native stream")
	}
	a1 := raw.(*lanUpload)
	a1.mu.Lock()
	a1.stream.conn.Close()
	a1.mu.Unlock()
	send(r.ID, lanChunk, data[lanChunk:2*lanChunk], 503)
	retry := call(start, 200)
	if retry.ID != r.ID || retry.Offset != 0 {
		t.Fatal(retry)
	}
	for pos := 0; pos < len(data); pos += lanChunk {
		send(r.ID, pos, data[pos:min(pos+lanChunk, len(data))], 200)
	}
	call(request{"op": "sendSeal", "id": r.ID}, 200)
	done(r.ID, "relay")
	if relayed.Load() != int64(len(data)) {
		t.Fatal("did not fall back")
	}
	read, e := os.ReadFile(filepath.Join(dst, "recovered.dat"))
	must(t, e)
	if !bytes.Equal(read, data) {
		t.Fatal("corrupted fallback")
	}
	// A revoked original device has no authority to commit, even after regrant.
	start["nonce"] = key()
	start["files"] = []DeliveryFile{{Path: "blocked.txt", Size: 15}}
	r = call(start, 200)
	send(r.ID, 0, data[:15], 200)
	must(t, c.SetTransfer(a.ID, false))
	must(t, c.SetTransfer(a.ID, true))
	call(request{"op": "sendSeal", "id": r.ID}, 403)
	call(request{"op": "sendAbort", "id": r.ID}, 200)
	if _, e = os.Stat(filepath.Join(dst, "blocked.txt")); !os.IsNotExist(e) {
		t.Fatal("revocation ignored")
	}
	loadWait(t, "staging removal", 8*time.Second, func() bool {
		names, _ := filepath.Glob(filepath.Join(dst, ".cloudreve-part-*"))
		return len(names) == 0
	})
}

func TestLANManagedNodeUsesExactLimits(t *testing.T) {
	lanLoopback(t)
	base := loadTestBaseDir(t)
	c := loadTestStartHub(t, base)
	a, src, _ := pairedLAN(t, c, base, "computer")
	code, id, err := c.Invite("Linux", c.hub.listener.Addr().String())
	must(t, err)
	var link Link
	if e := link.ServeEmpty(context.Background(), code, func(Link) error { return ErrBusy }, func() {}); e != ErrBusy {
		t.Fatal(e)
	}
	roots := scopedFixture(t)
	ln := policySocket(t)
	go ServeManagedStorage(ln, func() ([]ManagedRoot, error) { return roots, nil })
	connect := func() func() {
		ctx, cancel := context.WithCancel(context.Background())
		finished := make(chan error, 1)
		go func() {
			finished <- link.ServeManagedPolicy(ctx, ln.Addr().String(), ManagedPolicy{
				Limits: func([]ManagedDisk) ([]string, error) { return []string{"wrw"}, nil },
			})
		}()
		loadWait(t, "managed LAN ready", 6*time.Second, func() bool {
			d := c.Find(id)
			return d != nil && d.Info().Online && d.peer() != nil
		})
		return func() {
			cancel()
			select {
			case <-finished:
			case <-time.After(4 * time.Second):
				t.Fatal("node stuck")
			}
		}
	}
	stop := connect()
	s, e := c.ManagedSettings(id)
	must(t, e)
	must(t, c.SetManaged(id, DiskChange{LocalChange: LocalChange{Revision: s.Revision, Selected: []LocalChoice{{ID: "disk-one", Writable: true}}}, ConfirmWrite: true}))
	stop()
	defer connect()()
	const root = "系统卷/srv"
	const ro = "系统卷/media"
	data := bytes.Repeat([]byte("managed"), 120000)
	must(t, os.WriteFile(filepath.Join(src, "file.txt"), data, 0600))
	loadWaitIndexIdle(t, c, a.ID, "file.txt", 1)
	loadWaitIndexIdle(t, c, id, "srv", 1)
	q := NewCopyQueue(c)
	defer q.Close()
	must(t, q.EnableDeliveries(func(string, string, string) bool { return true }))
	send := func(from, p, to, target string) (DeliveryReceipt, error) {
		return q.StartDelivery(testGrant, DeliveryRequest{Nonce: key(), To: to, Target: target, Items: []CopyItem{{Device: from, Path: p}}})
	}
	if _, e = send(a.ID, "file.txt", id, ro); e == nil {
		t.Fatal("read-only destination accepted")
	}
	r, e := send(a.ID, "file.txt", id, root)
	must(t, e)
	if v := waitDelivery(t, q, r.ID, "done"); v.Route != "lan" {
		t.Fatal(v)
	}
	read, e := os.ReadFile(filepath.Join(roots[0].Paths["/srv"], "file.txt"))
	must(t, e)
	if !bytes.Equal(data, read) {
		t.Fatal("incorrect file")
	}
	loadWaitIndexIdle(t, c, id, "file.txt", 1)
	must(t, os.Remove(filepath.Join(src, "file.txt")))
	r, e = send(id, root+"/file.txt", a.ID, "")
	must(t, e)
	if v := waitDelivery(t, q, r.ID, "done"); v.Route != "lan" {
		t.Fatal(v)
	}
	read, e = os.ReadFile(filepath.Join(src, "file.txt"))
	must(t, e)
	if !bytes.Equal(data, read) {
		t.Fatal("incorrect reverse file")
	}
}

// The receiver discovers available interfaces when handling arm. If no
// interface exists the relay must not incur a speculative staging write.
func TestLANNoInterfaceSkipsReceiverStage(t *testing.T) {
	base := loadTestBaseDir(t)
	c := loadTestStartHub(t, base)
	type inspection struct {
		files []os.DirEntry
		err   error
	}
	observed := make(chan inspection, 1)
	old := lanNetworks
	root := filepath.Join(base, "target")
	lanNetworks = func() []lanNetwork {
		files, err := os.ReadDir(root)
		observed <- inspection{files, err}
		return nil
	}
	t.Cleanup(func() { lanNetworks = old })
	sender, _, _ := pairedLAN(t, c, base, "sender")
	receiver, dst, _ := pairedLAN(t, c, base, "target")
	must(t, c.SetExplorer(sender.ID, true))
	must(t, c.SetTransfer(sender.ID, true))
	q := NewCopyQueue(c)
	defer q.Close()
	must(t, q.EnableDeliveries(func(string, string, string) bool { return false }))
	g, err := c.DeliveryDeviceGrant(sender.ID)
	must(t, err)
	data := []byte("relay without a usable LAN")
	r, err := q.StartDelivery(g, DeliveryRequest{Nonce: key(), To: receiver.ID, Files: []DeliveryFile{{Path: "note.txt", Size: int64(len(data))}}})
	must(t, err)
	if offer, e := q.DirectOffer(context.Background(), g, r.ID); e == nil || offer != nil {
		t.Fatal("direct offer without an interface")
	}
	select {
	case result := <-observed:
		must(t, result.err)
		if len(result.files) != 0 {
			t.Fatalf("speculative receiver writes before LAN was available: %v", result.files)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing availability check")
	}
	_, err = q.AppendDelivery(g, r.ID, 0, data)
	must(t, err)
	_, err = q.SealDelivery(g, r.ID)
	must(t, err)
	v := waitForTask(t, q, g.Owner, r.ID, func(v CopyTask) bool { return copyTerminal(v.State) }, 10*time.Second)
	if v.State != "done" || v.Route != "relay" {
		t.Fatal(v)
	}
	written, err := os.ReadFile(filepath.Join(dst, "note.txt"))
	must(t, err)
	if !bytes.Equal(written, data) {
		t.Fatal("relay mismatch")
	}
}
