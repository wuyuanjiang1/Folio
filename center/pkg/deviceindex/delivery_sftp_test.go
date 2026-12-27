package deviceindex

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// sftpDeliveryShare maps remote SFTP paths (/docs/...) back onto an isolated
// temporary share root and delegates to the real share SFTP handlers so write,
// no-overwrite and staging rename rules match production shares.
type sftpDeliveryShare struct {
	sh   *share
	root string
}

func (s sftpDeliveryShare) mapReq(r *sftp.Request) *sftp.Request {
	fp := strings.TrimPrefix(r.Filepath, s.root)
	if fp == "" {
		fp = "/"
	}
	return &sftp.Request{
		Method:   r.Method,
		Filepath: fp,
		Flags:    r.Flags,
		Attrs:    r.Attrs,
		Target:   strings.TrimPrefix(r.Target, s.root),
	}
}

func (s sftpDeliveryShare) Filecmd(r *sftp.Request) error {
	return s.sh.Filecmd(s.mapReq(r))
}

func (s sftpDeliveryShare) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	return s.sh.Filelist(s.mapReq(r))
}

func (s sftpDeliveryShare) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	return s.sh.Fileread(s.mapReq(r))
}

func (s sftpDeliveryShare) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	return s.sh.Filewrite(s.mapReq(r))
}

type sftpDeliveryServer struct {
	mu     sync.Mutex
	root   string
	port   int
	cred   loadSFTPCred
	ln     net.Listener
	conns  map[net.Conn]struct{}
	closed bool
}

// startSFTPDeliveryServer listens on 127.0.0.1. Pass port 0 for an ephemeral
// port, or an existing server port to simulate power-on at the same address.
func startSFTPDeliveryServer(root string, port int, cred loadSFTPCred) (*sftpDeliveryServer, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", fmt.Sprint(port)))
	if err != nil {
		return nil, err
	}
	s := &sftpDeliveryServer{
		root:  root,
		port:  ln.Addr().(*net.TCPAddr).Port,
		cred:  cred,
		ln:    ln,
		conns: make(map[net.Conn]struct{}),
	}
	conf := &ssh.ServerConfig{PasswordCallback: func(conn ssh.ConnMetadata, b []byte) (*ssh.Permissions, error) {
		if conn.User() == "sftpdelivery" && string(b) == cred.pass {
			return nil, nil
		}
		return nil, ErrDenied
	}}
	conf.AddHostKey(cred.sign)
	go func() {
		for {
			conn, e := ln.Accept()
			if e != nil {
				return
			}
			s.mu.Lock()
			if s.closed {
				s.mu.Unlock()
				_ = conn.Close()
				return
			}
			s.conns[conn] = struct{}{}
			s.mu.Unlock()
			go s.serveConn(conn, conf)
		}
	}()
	return s, nil
}

func (s *sftpDeliveryServer) serveConn(conn net.Conn, conf *ssh.ServerConfig) {
	defer func() {
		_ = conn.Close()
		s.mu.Lock()
		delete(s.conns, conn)
		s.mu.Unlock()
	}()
	sc, chans, req, err := ssh.NewServerConn(conn, conf)
	if err != nil {
		return
	}
	defer sc.Close()
	go ssh.DiscardRequests(req)
	for ch := range chans {
		if ch.ChannelType() != "session" {
			_ = ch.Reject(ssh.UnknownChannelType, "only session supported")
			continue
		}
		stream, reqs, e := ch.Accept()
		if e != nil {
			return
		}
		go func() {
			defer stream.Close()
			for req := range reqs {
				if req.Type != "subsystem" || (len(req.Payload) >= 4 && string(req.Payload[4:]) != "sftp") {
					_ = req.Reply(false, nil)
					continue
				}
				_ = req.Reply(true, nil)
				root, err := os.OpenRoot(s.root)
				if err != nil {
					return
				}
				h := sftpDeliveryShare{sh: &share{&storage{Root: root}, true}, root: "/docs"}
				srv := sftp.NewRequestServer(stream, sftp.Handlers{FileGet: h, FilePut: h, FileCmd: h, FileList: h})
				_ = srv.Serve()
				_ = srv.Close()
				_ = root.Close()
				return
			}
		}()
	}
}

func (s *sftpDeliveryServer) stop() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()
	_ = s.ln.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	for c := range s.conns {
		_ = c.Close()
	}
}

func sftpDeliveryCatalog(t *testing.T, base string, localRoots map[string]string) *Catalog {
	t.Helper()
	sources := make([]Source, 0, len(localRoots))
	for id, root := range localRoots {
		must(t, os.MkdirAll(root, 0700))
		must(t, os.WriteFile(filepath.Join(root, Marker), []byte(id+"\n"), 0600))
		sources = append(sources, Source{ID: id, Name: id, Root: root, Writable: true})
	}
	c, err := New(Config{Cache: filepath.Join(base, "cache"), IntervalSeconds: 60, Devices: sources})
	must(t, err)
	vault := filepath.Join(base, "vault")
	must(t, os.MkdirAll(vault, 0700))
	must(t, c.initHub(vault))
	// Do NOT start the periodic index ticker or local refresh loop: only
	// production delivery/reconnect behavior may recover an offline device.
	for _, src := range sources {
		must(t, c.Find(src.ID).Refresh(context.Background()))
	}
	return c
}

func sftpDeliverySave(t *testing.T, c *Catalog, srv *sftpDeliveryServer, cred loadSFTPCred, indexed ...string) *Device {
	t.Helper()
	spec := Spec{
		Name: "SFTP投递测试", Kind: "sftp", Host: "127.0.0.1", Port: srv.port,
		User: "sftpdelivery", Password: cred.pass, Root: "/docs", Pin: cred.pin, Writable: true,
	}
	pin, err := spec.Probe()
	must(t, err)
	if pin != cred.pin {
		t.Fatalf("probe pin %q != expected %q", pin, cred.pin)
	}
	id, err := c.SaveSFTP(spec)
	must(t, err)
	t.Cleanup(func() { _ = c.RemoveRemote(id) })
	d := c.Find(id)
	loadWait(t, "initial online of "+id, 15*time.Second, func() bool { return d.Info().Online })
	for _, rel := range indexed {
		// Only seed the accessed parents before taking the receiver offline.
		d.Browse(context.Background(), pathDirOf(rel), "")
		p := rel
		loadWait(t, "initial index of "+p, 15*time.Second, func() bool {
			_, ok := c.IndexEntry(id, p)
			return ok && d.Info().Online
		})
	}
	return d
}

func sftpDeliveryOpenQueue(t *testing.T, c *Catalog, grant DeliveryGrant) *CopyQueue {
	t.Helper()
	q := NewCopyQueue(c)
	must(t, q.EnableDeliveries(func(owner, node, proof string) bool {
		return (DeliveryGrant{owner, node, proof}) == grant
	}))
	return q
}

func sftpDeliveryUpload(t *testing.T, q *CopyQueue, g DeliveryGrant, to, target, name string, data []byte) string {
	t.Helper()
	r, err := q.StartDelivery(g, DeliveryRequest{
		Nonce: key(), To: to, Target: target,
		Files: []DeliveryFile{{Path: name, Size: int64(len(data))}},
	})
	must(t, err)
	for off := 0; off < len(data); off += deliveryChunk {
		_, err = q.AppendDelivery(g, r.ID, int64(off), data[off:min(off+deliveryChunk, len(data))])
		must(t, err)
	}
	_, err = q.SealDelivery(g, r.ID)
	must(t, err)
	return r.ID
}

func sftpDeliveryRef(t *testing.T, q *CopyQueue, g DeliveryGrant, from, srcPath, to, target string) string {
	t.Helper()
	r, err := q.StartDelivery(g, DeliveryRequest{
		Nonce: key(), To: to, Target: target,
		Items: []CopyItem{{Device: from, Path: srcPath}},
	})
	must(t, err)
	return r.ID
}

func sftpDeliveryWaitState(t *testing.T, q *CopyQueue, g DeliveryGrant, id, state string, timeout time.Duration) CopyTask {
	t.Helper()
	v := waitForTask(t, q, g.Owner, id, func(v CopyTask) bool {
		return v.State == state || copyTerminal(v.State)
	}, timeout)
	if v.State != state {
		t.Fatalf("task %s expected state %q, got %+v", id, state, v)
	}
	return v
}

func sftpDeliveryWaitAllTerminal(t *testing.T, q *CopyQueue, g DeliveryGrant, ids []string, deadline time.Time) map[string]CopyTask {
	t.Helper()
	out := make(map[string]CopyTask, len(ids))
	remaining := make(map[string]bool, len(ids))
	for _, id := range ids {
		remaining[id] = true
	}
	for len(remaining) > 0 {
		left := time.Until(deadline)
		if left <= 0 {
			for id := range remaining {
				out[id] = findTask(t, q, g.Owner, id)
			}
			t.Fatalf("tasks did not reach terminal state before 40s deadline: %+v", out)
		}
		if left > 500*time.Millisecond {
			left = 500 * time.Millisecond
		}
		deadlineSlice := time.Now().Add(left)
		for _, id := range ids {
			if !remaining[id] {
				continue
			}
			v := findTask(t, q, g.Owner, id)
			if copyTerminal(v.State) {
				out[id] = v
				delete(remaining, id)
			}
		}
		if len(remaining) == 0 {
			break
		}
		now := time.Now()
		if !now.Before(deadlineSlice) {
			continue
		}
		time.Sleep(50 * time.Millisecond)
	}
	return out
}

// TestDeliverySFTPOfflineQueueAutoReconnectNoOverwrite powers a real local
// SFTP receiver off, queues upload + reference + same-name deliveries, restarts
// the center copy queue while offline, powers the receiver back on at the same
// pin/port, and never calls Browse/Refresh/RequestIndex: delivery must complete
// automatically within 40 seconds and must never overwrite existing files.
func TestDeliverySFTPOfflineQueueAutoReconnectNoOverwrite(t *testing.T) {
	base := loadTestBaseDir(t)
	if !AllowedShareRoot(base) {
		t.Fatalf("temp base %s is not an allowed share root", base)
	}
	rootA := filepath.Join(base, "receiverA")
	localRoot := filepath.Join(base, "localPC")
	must(t, os.MkdirAll(filepath.Join(rootA, "inbox"), 0700))
	must(t, os.WriteFile(filepath.Join(rootA, "inbox", "clash.txt"), []byte("original-existing-content"), 0600))
	must(t, os.MkdirAll(localRoot, 0700))
	must(t, os.WriteFile(filepath.Join(localRoot, Marker), []byte("localPC\n"), 0600))
	must(t, os.WriteFile(filepath.Join(localRoot, "from-local.txt"), []byte("local-reference-payload"), 0600))

	credA := loadNewSFTPCred(t)
	srvA, err := startSFTPDeliveryServer(rootA, 0, credA)
	must(t, err)
	defer srvA.stop()

	c := sftpDeliveryCatalog(t, base, map[string]string{"localPC": localRoot})
	devA := sftpDeliverySave(t, c, srvA, credA, "inbox", "inbox/clash.txt")
	savedPort := srvA.port
	savedID := devA.ID

	grant := DeliveryGrant{Owner: "account/sftp-owner", Proof: "sftp-test-session"}
	q := sftpDeliveryOpenQueue(t, c, grant)

	// Power off receiver A and ensure new connections are refused.
	srvA.stop()
	var refused bool
	for i := 0; i < 100; i++ {
		conn, e := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", fmt.Sprint(savedPort)), 100*time.Millisecond)
		if e != nil {
			refused = true
			break
		}
		_ = conn.Close()
		time.Sleep(20 * time.Millisecond)
	}
	if !refused {
		t.Fatal("SFTP receiver port still accepting connections after stop")
	}

	// 1) Direct upload via center spool while offline.
	idUpload := sftpDeliveryUpload(t, q, grant, devA.ID, "inbox", "queued-offline.txt", []byte("uploaded-while-A-offline"))
	// 2) Reference delivery from local PC while receiver offline.
	idRef := sftpDeliveryRef(t, q, grant, "localPC", "from-local.txt", devA.ID, "inbox")
	// 3) Same-name delivery colliding with inbox/clash.txt on target.
	idClash := sftpDeliveryUpload(t, q, grant, devA.ID, "inbox", "clash.txt", []byte("should-never-overwrite"))

	sftpDeliveryWaitState(t, q, grant, idUpload, "waiting", 15*time.Second)
	sftpDeliveryWaitState(t, q, grant, idRef, "waiting", 15*time.Second)
	sftpDeliveryWaitState(t, q, grant, idClash, "waiting", 15*time.Second)

	// Restart center queue while receiver remains offline: sealed tasks persist.
	q.Close()
	q = sftpDeliveryOpenQueue(t, c, grant)
	t.Cleanup(q.Close)
	sftpDeliveryWaitState(t, q, grant, idUpload, "waiting", 15*time.Second)

	// Power A back on at the exact same port, host key (pin) and credentials.
	srvA2, err := startSFTPDeliveryServer(rootA, savedPort, credA)
	must(t, err)
	defer srvA2.stop()
	if srvA2.port != savedPort {
		t.Fatalf("receiver restarted on different port %d != %d", srvA2.port, savedPort)
	}
	bootAt := time.Now()
	deadline := bootAt.Add(40 * time.Second)

	// Strictly NO d.Browse, d.Refresh or c.RequestIndex from here on.
	got := sftpDeliveryWaitAllTerminal(t, q, grant, []string{idUpload, idRef, idClash}, deadline)
	elapsed := time.Since(bootAt)
	t.Logf("terminal states after same-pin power-on (no manual Browse/Refresh) in %s: upload=%s ref=%s clash=%s (msg: %s | %s)",
		elapsed, got[idUpload].State, got[idRef].State, got[idClash].State, got[idUpload].Message, got[idClash].Message)

	if devA.ID != savedID || devA.remote.spec.Pin != credA.pin {
		t.Fatal("device identity or pin changed across power cycle")
	}
	if got[idUpload].State != "done" {
		t.Fatalf("offline upload not auto-delivered: %+v", got[idUpload])
	}
	if got[idRef].State != "done" {
		t.Fatalf("offline reference not auto-delivered: %+v", got[idRef])
	}
	if got[idClash].State != "failed" {
		t.Fatalf("same-name collision should fail without overwriting, got %+v", got[idClash])
	}
	if elapsed >= 40*time.Second {
		t.Fatalf("delivery took %s, exceeds 40s", elapsed)
	}

	if b, e := os.ReadFile(filepath.Join(rootA, "inbox", "queued-offline.txt")); e != nil || string(b) != "uploaded-while-A-offline" {
		t.Fatalf("delivered upload mismatch: %q err=%v", b, e)
	}
	if b, e := os.ReadFile(filepath.Join(rootA, "inbox", "from-local.txt")); e != nil || string(b) != "local-reference-payload" {
		t.Fatalf("delivered reference mismatch: %q err=%v", b, e)
	}
	if b, e := os.ReadFile(filepath.Join(rootA, "inbox", "clash.txt")); e != nil || string(b) != "original-existing-content" {
		t.Fatalf("existing file was overwritten or changed: %q err=%v", b, e)
	}
	// No staging directory left behind on target root.
	entries, err := os.ReadDir(filepath.Join(rootA, "inbox"))
	must(t, err)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
			t.Fatalf("leftover staging entry on target: %s", e.Name())
		}
	}
}

// TestDeliverySFTPBidirectionalTwoRemotes verifies two real SFTP receivers
// can exchange files in both directions (A -> B and B -> A), including an
// offline B -> A delivery that auto-lands on same-address power-on.
func TestDeliverySFTPBidirectionalTwoRemotes(t *testing.T) {
	base := loadTestBaseDir(t)
	rootA := filepath.Join(base, "sftpA")
	rootB := filepath.Join(base, "sftpB")
	must(t, os.MkdirAll(filepath.Join(rootA, "drop"), 0700))
	must(t, os.MkdirAll(filepath.Join(rootB, "inbox"), 0700))
	must(t, os.WriteFile(filepath.Join(rootA, "a-to-b.txt"), []byte("payload-A-to-B"), 0600))
	must(t, os.WriteFile(filepath.Join(rootB, "b-to-a.txt"), []byte("payload-B-to-A"), 0600))
	must(t, os.WriteFile(filepath.Join(rootB, "clash-b.txt"), []byte("keep-B-original"), 0600))
	must(t, os.WriteFile(filepath.Join(rootB, "b-offline.txt"), []byte("payload-B-offline-to-A"), 0600))

	credA := loadNewSFTPCred(t)
	credB := loadNewSFTPCred(t)
	srvA, err := startSFTPDeliveryServer(rootA, 0, credA)
	must(t, err)
	defer srvA.stop()
	srvB, err := startSFTPDeliveryServer(rootB, 0, credB)
	must(t, err)
	defer srvB.stop()

	c := sftpDeliveryCatalog(t, base, nil)
	devA := sftpDeliverySave(t, c, srvA, credA, "drop", "a-to-b.txt")
	devB := sftpDeliverySave(t, c, srvB, credB, "inbox", "b-to-a.txt", "clash-b.txt", "b-offline.txt")
	grant := DeliveryGrant{Owner: "account/sftp-bi", Proof: "sftp-bi-session"}
	q := sftpDeliveryOpenQueue(t, c, grant)
	t.Cleanup(q.Close)

	// A -> B online reference delivery.
	idAB := sftpDeliveryRef(t, q, grant, devA.ID, "a-to-b.txt", devB.ID, "inbox")
	if v := waitForTask(t, q, grant.Owner, idAB, func(v CopyTask) bool { return copyTerminal(v.State) }, 30*time.Second); v.State != "done" {
		t.Fatalf("A->B online reference failed: %+v", v)
	}
	if b, e := os.ReadFile(filepath.Join(rootB, "inbox", "a-to-b.txt")); e != nil || string(b) != "payload-A-to-B" {
		t.Fatalf("A->B file content %q err=%v", b, e)
	}

	// Collision B -> A while A online: inbox/drop name collides on target.
	must(t, os.WriteFile(filepath.Join(rootA, "drop", "b-to-a.txt"), []byte("keep-A-original"), 0600))
	// Refresh via index scan only to index target collision precondition? Instead
	// target root is writable and publish checks live absence via SFTP, so queue directly.
	idClashBA := sftpDeliveryRef(t, q, grant, devB.ID, "b-to-a.txt", devA.ID, "drop")
	if v := waitForTask(t, q, grant.Owner, idClashBA, func(v CopyTask) bool { return copyTerminal(v.State) }, 30*time.Second); v.State != "failed" {
		t.Fatalf("expected collision failure B->A, got %+v", v)
	}
	if b, _ := os.ReadFile(filepath.Join(rootA, "drop", "b-to-a.txt")); string(b) != "keep-A-original" {
		t.Fatalf("A existing file overwritten: %q", b)
	}

	// B -> A offline queue: power off A, queue B -> A into drop/, power A on.
	srvA.stop()
	idBAOffline := sftpDeliveryRef(t, q, grant, devB.ID, "b-offline.txt", devA.ID, "drop")
	sftpDeliveryWaitState(t, q, grant, idBAOffline, "waiting", 15*time.Second)

	srvA2, err := startSFTPDeliveryServer(rootA, srvA.port, credA)
	must(t, err)
	defer srvA2.stop()
	bootAt := time.Now()
	got := sftpDeliveryWaitAllTerminal(t, q, grant, []string{idBAOffline}, bootAt.Add(40*time.Second))
	t.Logf("B->A offline auto-delivery after same-pin power-on in %s: %s", time.Since(bootAt), got[idBAOffline].State)
	if got[idBAOffline].State != "done" {
		t.Fatalf("B->A offline reference not auto-delivered: %+v", got[idBAOffline])
	}
	if b, e := os.ReadFile(filepath.Join(rootA, "drop", "b-offline.txt")); e != nil || string(b) != "payload-B-offline-to-A" {
		t.Fatalf("B->A offline delivered content mismatch: %q err=%v", b, e)
	}
	if b, _ := os.ReadFile(filepath.Join(rootA, "drop", "b-to-a.txt")); string(b) != "keep-A-original" {
		t.Fatalf("A existing clash file changed after offline delivery: %q", b)
	}
}
