package deviceindex

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// TestMain keeps the per-test root outside protected locations.
func loadTestBaseDir(t *testing.T) string {
	t.Helper()
	abs := t.TempDir()
	homeDir := filepath.Join(abs, "home")
	must(t, os.MkdirAll(homeDir, 0700))
	t.Setenv("HOME", homeDir)
	return abs
}

func loadTestCatalog(t *testing.T, base string) *Catalog {
	t.Helper()
	c, err := New(Config{Cache: filepath.Join(base, "cache"), IntervalSeconds: 60})
	must(t, err)
	vault := filepath.Join(base, "vault")
	must(t, os.MkdirAll(vault, 0700))
	must(t, c.initHub(vault))
	ctx, cancel := context.WithCancel(context.Background())
	c.StartIndex(ctx)
	t.Cleanup(cancel)
	return c
}

func loadTestStartHub(t *testing.T, base string) *Catalog {
	t.Helper()
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c := loadTestCatalog(t, base)
	must(t, c.hub.listen())
	t.Cleanup(func() { _ = c.hub.listener.Close() })
	return c
}

func loadWait(t *testing.T, what string, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	if cond() {
		return
	}
	t.Fatal("timeout waiting for " + what)
}

func loadWaitIndexIdle(t *testing.T, c *Catalog, id string, q string, want int) {
	t.Helper()
	loadWait(t, "device "+id, 10*time.Second, func() bool { return c.Find(id) != nil })
	d := c.Find(id)
	must(t, c.RequestIndex(id))
	loadWait(t, "index of "+q, 20*time.Second, func() bool {
		r, err := c.SearchIndex(IndexQuery{Device: id, Q: q})
		if err == nil && r.Total == want && !d.Info().Scanning {
			return true
		}
		if !d.Info().Scanning {
			_ = c.RequestIndex(id)
		}
		return false
	})
}

type loadSFTPShare struct {
	sh   *share
	root string
	srv  *loadSFTPServer
}

// Read-only handlers avoid mutating shared sftp.Request paths or copying its
// internal mutex. Counters still allow verifying RequestIndex coalescing.

func (s loadSFTPShare) Filecmd(r *sftp.Request) error { return ErrDenied }

func (s loadSFTPShare) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "List" {
		s.srv.lists.Add(1)
		rel := strings.TrimPrefix(r.Filepath, s.root)
		if rel == "" || rel == "/" {
			s.srv.rootLists.Add(1)
		}
	}
	if r.Method == "Stat" || r.Method == "Lstat" {
		st, err := inspect(s.sh.r, strings.TrimPrefix(strings.TrimPrefix(r.Filepath, s.root), "/"))
		if err != nil {
			return nil, err
		}
		return files{st}, nil
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	rel := strings.TrimPrefix(strings.TrimPrefix(r.Filepath, s.root), "/")
	if rel == "" {
		rel = "."
	}
	dir, err := folder(&storage{Root: root}, rel)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	ls, err := dir.Readdir(-1)
	if err != nil {
		return nil, err
	}
	out := make(files, 0, len(ls))
	for _, it := range ls {
		if !it.IsDir() && !it.Mode().IsRegular() {
			continue
		}
		out = append(out, it)
	}
	return out, nil
}

func (s loadSFTPShare) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	return nil, os.ErrPermission
}

func (s loadSFTPShare) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	return nil, ErrDenied
}

type loadSFTPCred struct {
	pass string
	sign ssh.Signer
	pin  string
}

func loadNewSFTPCred(t *testing.T) loadSFTPCred {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	signer, err := ssh.NewSignerFromKey(priv)
	must(t, err)
	return loadSFTPCred{pass: key(), sign: signer, pin: ssh.FingerprintSHA256(signer.PublicKey())}
}

type loadSFTPServer struct {
	ln        net.Listener
	root      string
	cred      loadSFTPCred
	port      int
	lists     atomic.Int64
	rootLists atomic.Int64
	mu        sync.Mutex
	conns     map[net.Conn]struct{}
	stopped   bool
}

func loadStartSFTPServer(t *testing.T, dir string, port int, cred loadSFTPCred) (*loadSFTPServer, error) {
	addr := net.JoinHostPort("127.0.0.1", fmt.Sprint(port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	s := &loadSFTPServer{ln: ln, root: dir, cred: cred, port: ln.Addr().(*net.TCPAddr).Port, conns: map[net.Conn]struct{}{}}
	conf := &ssh.ServerConfig{PasswordCallback: func(conn ssh.ConnMetadata, b []byte) (*ssh.Permissions, error) {
		if conn.User() == "loadtest" && string(b) == cred.pass {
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
			if s.stopped {
				s.mu.Unlock()
				_ = conn.Close()
				return
			}
			s.conns[conn] = struct{}{}
			s.mu.Unlock()
			go func() {
				defer func() {
					_ = conn.Close()
					s.mu.Lock()
					delete(s.conns, conn)
					s.mu.Unlock()
				}()
				sc, chans, req, e := ssh.NewServerConn(conn, conf)
				if e != nil {
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(req)
				for ch := range chans {
					stream, reqs, e := ch.Accept()
					if e != nil {
						return
					}
					go func() {
						for req := range reqs {
							if req.Type != "subsystem" {
								_ = req.Reply(false, nil)
								continue
							}
							_ = req.Reply(true, nil)
							root, err := os.OpenRoot(s.root)
							if err != nil {
								return
							}
							sh := &share{&storage{Root: root}, true}
							h := loadSFTPShare{sh, s.root, s}
							handlers := sftp.Handlers{FileGet: h, FilePut: h, FileCmd: h, FileList: h}
							srv := sftp.NewRequestServer(stream, handlers)
							_ = srv.Serve()
							_ = srv.Close()
							_ = root.Close()
							return
						}
					}()
				}
			}()
		}
	}()
	return s, nil
}

func (s *loadSFTPServer) stop() {
	s.mu.Lock()
	s.stopped = true
	s.mu.Unlock()
	_ = s.ln.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	for c := range s.conns {
		_ = c.Close()
	}
}

func loadMakeDirs(root string, dirs int, fileName string) error {
	for i := 0; i < dirs; i++ {
		d := filepath.Join(root, fmt.Sprintf("dir_%03d", i))
		if err := os.MkdirAll(d, 0700); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(d, fileName), []byte("payload"), 0600); err != nil {
			return err
		}
	}
	return nil
}

func TestLoadLinkScanKeepsBrowseAndSearchResponsive(t *testing.T) {
	base := loadTestBaseDir(t)
	folder := filepath.Join(base, "share")
	must(t, os.MkdirAll(folder, 0700))
	const dirCount = 150
	must(t, loadMakeDirs(folder, dirCount, "probe_note.txt"))
	must(t, os.MkdirAll(filepath.Join(base, "cfgdir"), 0700))

	c := loadTestStartHub(t, base)
	code, id, err := c.Invite("负载节点", c.hub.listener.Addr().String())
	must(t, err)
	cfg := filepath.Join(base, "cfgdir", "link.json")
	l := &Link{Folder: folder, Writable: true}
	done := make(chan error, 1)
	go func() { done <- l.Run(cfg, code, func() {}) }()
	t.Cleanup(func() {
		if d := c.Find(id); d != nil {
			_ = c.RemoveRemote(id)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
	})

	loadWait(t, "Link online", 10*time.Second, func() bool {
		select {
		case e := <-done:
			t.Fatalf("Link exited early: %v", e)
		default:
		}
		d := c.Find(id)
		return d != nil && d.Info().Online
	})
	d := c.Find(id)
	must(t, c.RequestIndex(id))
	loadWait(t, "initial Link index", 20*time.Second, func() bool {
		r, err := c.SearchIndex(IndexQuery{Device: id, Q: "probe_note.txt"})
		return err == nil && r.Total == dirCount && !d.Info().Scanning
	})

	// Run an explicit background pass over all 150 directories and keep
	// exercising plain d.Browse plus non-empty file searches concurrently.
	must(t, c.RequestIndex(id))
	loadWait(t, "background scan started", 5*time.Second, func() bool { return d.Info().Scanning })
	scanStart := time.Now()
	const maxBrowseLatency = 1200 * time.Millisecond
	const maxSearchLatency = 500 * time.Millisecond
	maxBrowse, maxSearch := time.Duration(0), time.Duration(0)
	browsesWhileScanning := 0

	for d.Info().Scanning && time.Since(scanStart) < 15*time.Second {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		t0 := time.Now()
		d.Browse(ctx, "dir_075", "")
		bt := time.Since(t0)
		cancel()
		if bt > maxBrowse {
			maxBrowse = bt
		}
		if bt >= maxBrowseLatency {
			t.Fatalf("d.Browse blocked during background scan: took %v (limit %v, scan running for %v)", bt, maxBrowseLatency, time.Since(scanStart))
		}
		if _, ok := d.Lookup("dir_075/probe_note.txt"); !ok {
			t.Fatal("Browse did not leave dir_075/probe_note.txt in index")
		}
		if d.Info().Scanning {
			browsesWhileScanning++
		}

		t1 := time.Now()
		res, err := c.SearchIndex(IndexQuery{Device: id, Q: "probe_note.txt", Offset: 0, Limit: 60})
		st := time.Since(t1)
		if err != nil {
			t.Fatal("SearchIndex during scan:", err)
		}
		if st > maxSearch {
			maxSearch = st
		}
		if st >= maxSearchLatency {
			t.Fatalf("SearchIndex blocked during background scan: took %v", st)
		}
		if res.Total == 0 || len(res.Items) == 0 {
			t.Fatalf("non-empty search returned no items during scan: %+v", res)
		}
		time.Sleep(20 * time.Millisecond)
	}

	loadWait(t, "background scan to finish", 15*time.Second, func() bool { return !d.Info().Scanning })
	scanDur := time.Since(scanStart)
	if browsesWhileScanning < 5 {
		t.Fatalf("expected concurrent Browse calls during scan, only observed %d (scan %v)", browsesWhileScanning, scanDur)
	}
	res, err := c.SearchIndex(IndexQuery{Device: id, Q: "probe_note.txt"})
	must(t, err)
	if res.Total != dirCount || res.Scanning {
		t.Fatalf("final index incomplete: total=%d scanning=%v", res.Total, res.Scanning)
	}
	t.Logf("Link 150-dir scan %v; max Browse %v, max SearchIndex %v (%d concurrent browses)", scanDur, maxBrowse, maxSearch, browsesWhileScanning)
}

func TestLoadRequestIndexBurstDedupAndPagination(t *testing.T) {
	base := loadTestBaseDir(t)
	root := filepath.Join(base, "sftproot")
	must(t, os.MkdirAll(root, 0700))
	const dirCount = 120
	must(t, loadMakeDirs(root, dirCount, "dedup_doc.txt"))

	cred := loadNewSFTPCred(t)
	srv, err := loadStartSFTPServer(t, root, 0, cred)
	must(t, err)
	t.Cleanup(srv.stop)

	c := loadTestCatalog(t, base)
	spec := Spec{Name: "负载SFTP", Host: "127.0.0.1", Port: srv.port, User: "loadtest", Password: cred.pass, Root: root, Pin: cred.pin, Writable: true}
	id, err := c.SaveSFTP(spec)
	must(t, err)
	t.Cleanup(func() { _ = c.RemoveRemote(id) })
	d := c.Find(id)
	loadWaitIndexIdle(t, c, id, "dedup_doc.txt", dirCount)

	// 120 root directories page cleanly at the 60-item boundary.
	p1, err := c.SearchIndex(IndexQuery{Device: id, Path: "", List: true, Offset: 0, Limit: 60})
	must(t, err)
	p2, err := c.SearchIndex(IndexQuery{Device: id, Path: "", List: true, Offset: 60, Limit: 60})
	must(t, err)
	if p1.Total != dirCount || p2.Total != dirCount || len(p1.Items) != 60 || len(p2.Items) != dirCount-60 {
		t.Fatalf("unexpected 60-item pagination: p1=%d/%d p2=%d/%d", len(p1.Items), p1.Total, len(p2.Items), p2.Total)
	}
	seenPage := map[string]bool{}
	for _, it := range append(append([]IndexHit{}, p1.Items...), p2.Items...) {
		if seenPage[it.Entry.Path] {
			t.Fatal("duplicate entry across pages", it.Entry.Path)
		}
		seenPage[it.Entry.Path] = true
	}

	// Concurrent burst of RequestIndex must coalesce into one pass, not N scans.
	srv.lists.Store(0)
	srv.rootLists.Store(0)
	must(t, c.RequestIndex(id))
	loadWait(t, "scan started for burst", 5*time.Second, func() bool { return d.Info().Scanning })

	stopSpam := make(chan struct{})
	var spamWG sync.WaitGroup
	spamWG.Add(1)
	go func() {
		defer spamWG.Done()
		for {
			select {
			case <-stopSpam:
				return
			default:
				_ = c.RequestIndex(id)
				time.Sleep(5 * time.Millisecond)
			}
		}
	}()

	gate := make(chan struct{})
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-gate
			for i := 0; i < 25; i++ {
				must(t, c.RequestIndex(id))
			}
		}()
	}
	close(gate)
	wg.Wait()
	close(stopSpam)
	spamWG.Wait()

	loadWait(t, "coalesced scan to finish", 20*time.Second, func() bool { return !d.Info().Scanning })
	// Give any (unexpected) queued follow-up pass time to start, then verify quiescence.
	time.Sleep(300 * time.Millisecond)
	rootLists := srv.rootLists.Load()
	totalLists := srv.lists.Load()
	if rootLists < 1 || rootLists > 3 || totalLists > int64(4*(dirCount+1)) {
		t.Fatalf("RequestIndex not deduplicated: root listings=%d total listings=%d for %d dirs", rootLists, totalLists, dirCount)
	}
	r, err := c.SearchIndex(IndexQuery{Device: id, Q: "dedup_doc.txt"})
	must(t, err)
	if r.Total != dirCount {
		t.Fatalf("index entries wrong after burst: total=%d want %d", r.Total, dirCount)
	}
	t.Logf("400+ concurrent RequestIndex calls produced %d root listings and %d total listings", rootLists, totalLists)
}

// TestLoadLinkReconnectSameNameDir covers agent disconnect/reconnect where a
// directory with the same name is replaced while offline: old entries (61
// files + an old subdir) must disappear and 60/61 pagination must only return
// the new generation's entries.
func TestLoadLinkReconnectSameNameDir(t *testing.T) {
	base := loadTestBaseDir(t)
	folder := filepath.Join(base, "share")
	same := filepath.Join(folder, "SameDir")
	must(t, os.MkdirAll(filepath.Join(same, "oldsub"), 0700))
	must(t, os.MkdirAll(filepath.Join(folder, "KeepDir"), 0700))
	for i := 0; i < 61; i++ {
		must(t, os.WriteFile(filepath.Join(same, fmt.Sprintf("old_item_%03d.txt", i)), []byte("old"), 0600))
	}
	must(t, os.WriteFile(filepath.Join(same, "oldsub", "legacy.txt"), []byte("old"), 0600))
	must(t, os.WriteFile(filepath.Join(folder, "KeepDir", "keep.txt"), []byte("keep"), 0600))

	c := loadTestStartHub(t, base)
	code, id, err := c.Invite("重连节点", c.hub.listener.Addr().String())
	must(t, err)
	cfg := filepath.Join(base, "cfgdir", "link.json")
	must(t, os.MkdirAll(filepath.Dir(cfg), 0700))
	l := &Link{Folder: folder, Writable: true}
	done := make(chan error, 1)
	go func() { done <- l.Run(cfg, code, func() {}) }()
	t.Cleanup(func() {
		if d := c.Find(id); d != nil {
			_ = c.RemoveRemote(id)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
	})

	loadWaitIndexIdle(t, c, id, "old_item_060.txt", 1)
	d := c.Find(id)
	lr, err := c.SearchIndex(IndexQuery{Device: id, Path: "SameDir", List: true, Offset: 0, Limit: 60})
	must(t, err)
	if lr.Total != 62 { // 61 files + oldsub directory
		t.Fatalf("expected 62 children in SameDir, got %d", lr.Total)
	}
	lr2, err := c.SearchIndex(IndexQuery{Device: id, Path: "SameDir", List: true, Offset: 60, Limit: 60})
	must(t, err)
	if len(lr.Items) != 60 || len(lr2.Items) != 2 || lr2.Total != 62 {
		t.Fatalf("60-item page edge failed before reconnect: %d / %d (totals %d/%d)", len(lr.Items), len(lr2.Items), lr.Total, lr2.Total)
	}
	assertPage60AndTail := func(dirPath string, offset60Total int, tailCount int) {
		t.Helper()
		a, e := c.SearchIndex(IndexQuery{Device: id, Path: dirPath, List: true, Offset: 0, Limit: 60})
		must(t, e)
		b, e := c.SearchIndex(IndexQuery{Device: id, Path: dirPath, List: true, Offset: 60, Limit: 60})
		must(t, e)
		if a.Total != offset60Total || b.Total != offset60Total || len(a.Items) != 60 || len(b.Items) != tailCount {
			t.Fatalf("pagination mismatch for %s: page1=%d(total %d) page2=%d(total %d)", dirPath, len(a.Items), a.Total, len(b.Items), b.Total)
		}
		seen := map[string]bool{}
		for _, it := range append(append([]IndexHit{}, a.Items...), b.Items...) {
			if seen[it.Entry.Path] {
				t.Fatal("duplicate path across page boundary", it.Entry.Path)
			}
			seen[it.Entry.Path] = true
		}
	}
	assertPage60AndTail("SameDir", 62, 2)

	// Disconnect agent.
	d.remote.mu.Lock()
	agent := d.remote.agent
	if agent != nil {
		_ = agent.Close()
	}
	d.remote.mu.Unlock()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Link did not exit after disconnect")
	}
	loadWait(t, "Link offline", 5*time.Second, func() bool { return !d.Info().Online })

	// Replace SameDir with same name but completely new contents (61 files).
	must(t, os.RemoveAll(same))
	must(t, os.MkdirAll(same, 0700))
	for i := 0; i < 61; i++ {
		must(t, os.WriteFile(filepath.Join(same, fmt.Sprintf("new_item_%03d.txt", i)), []byte("new"), 0600))
	}

	// Reconnect with saved pairing credentials and request a fresh full index.
	l2 := &Link{}
	done2 := make(chan error, 1)
	go func() { done2 <- l2.Run(cfg, "", func() {}) }()
	t.Cleanup(func() {
		_ = c.RemoveRemote(id)
		select {
		case <-done2:
		case <-time.After(5 * time.Second):
		}
	})
	loadWaitIndexIdle(t, c, id, "new_item_060.txt", 1)

	for _, stale := range []string{"old_item_", "old_item_060", "legacy.txt"} {
		r, e := c.SearchIndex(IndexQuery{Device: id, Q: stale})
		must(t, e)
		if r.Total != 0 {
			t.Fatalf("stale search results for %q after reconnect: %d", stale, r.Total)
		}
	}
	for _, p := range []string{"SameDir/old_item_000.txt", "SameDir/old_item_060.txt", "SameDir/oldsub", "SameDir/oldsub/legacy.txt"} {
		if _, ok := c.IndexEntry(id, p); ok {
			t.Fatal("stale IndexEntry survived reconnect:", p)
		}
		if _, ok := d.Lookup(p); ok {
			t.Fatal("stale Lookup survived reconnect:", p)
		}
	}
	for _, p := range []string{"SameDir/new_item_000.txt", "SameDir/new_item_060.txt", "KeepDir/keep.txt"} {
		hit, ok := c.IndexEntry(id, p)
		if !ok || !hit.Online {
			t.Fatalf("expected live indexed entry %s, ok=%v", p, ok)
		}
	}
	// 61 new files -> exact 60/61 pagination with no stale overlap.
	a, e := c.SearchIndex(IndexQuery{Device: id, Path: "SameDir", List: true, Offset: 0, Limit: 60})
	must(t, e)
	b, e := c.SearchIndex(IndexQuery{Device: id, Path: "SameDir", List: true, Offset: 60, Limit: 60})
	must(t, e)
	if a.Total != 61 || b.Total != 61 || len(a.Items) != 60 || len(b.Items) != 1 || b.Items[0].Entry.Path != "SameDir/new_item_060.txt" {
		t.Fatalf("60/61 pagination after reconnect wrong: p1=%d/%d p2=%d/%d", len(a.Items), a.Total, len(b.Items), b.Total)
	}
}

// Also exercise SFTP drop + server restart on the same address/port (so the
// saved Spec/pin reconnects to the same device ID) with a replaced SameDir.
func TestLoadSFTPReconnectSameNameDir(t *testing.T) {
	base := loadTestBaseDir(t)
	root := filepath.Join(base, "sftproot")
	same := filepath.Join(root, "SameDir")
	must(t, os.MkdirAll(same, 0700))
	must(t, os.MkdirAll(filepath.Join(root, "KeepDir"), 0700))
	for i := 0; i < 61; i++ {
		must(t, os.WriteFile(filepath.Join(same, fmt.Sprintf("old_file_%03d.txt", i)), []byte("old"), 0600))
	}
	must(t, os.WriteFile(filepath.Join(root, "KeepDir", "keep.txt"), []byte("keep"), 0600))

	cred := loadNewSFTPCred(t)
	srv, err := loadStartSFTPServer(t, root, 0, cred)
	must(t, err)
	c := loadTestCatalog(t, base)
	spec := Spec{Name: "SFTP重连", Host: "127.0.0.1", Port: srv.port, User: "loadtest", Password: cred.pass, Root: root, Pin: cred.pin, Writable: true}
	id, err := c.SaveSFTP(spec)
	must(t, err)
	t.Cleanup(func() { _ = c.RemoveRemote(id) })
	t.Cleanup(srv.stop)
	d := c.Find(id)
	loadWaitIndexIdle(t, c, id, "old_file_060.txt", 1)

	// Bring server down and confirm device drops offline.
	srv.stop()
	loadWait(t, "SFTP device offline", 10*time.Second, func() bool {
		d.Browse(context.Background(), "", "")
		return !d.Info().Online
	})

	must(t, os.RemoveAll(same))
	must(t, os.MkdirAll(same, 0700))
	for i := 0; i < 61; i++ {
		must(t, os.WriteFile(filepath.Join(same, fmt.Sprintf("fresh_file_%03d.txt", i)), []byte("new"), 0600))
	}

	srv2, err := loadStartSFTPServer(t, root, srv.port, cred)
	must(t, err)
	defer srv2.stop()

	// RequestIndex alone does not clear d.online=false on error, so keep
	// polling until a pass over the restarted server completes.
	loadWait(t, "SFTP reconnect and reindex", 20*time.Second, func() bool {
		r, e := c.SearchIndex(IndexQuery{Device: id, Q: "fresh_file_060.txt"})
		if e == nil && r.Total == 1 && !d.Info().Scanning {
			return true
		}
		if !d.Info().Scanning {
			_ = c.RequestIndex(id)
		}
		return false
	})

	old, e := c.SearchIndex(IndexQuery{Device: id, Q: "old_file_"})
	must(t, e)
	if old.Total != 0 {
		t.Fatalf("stale SFTP entries survived reconnect: %d", old.Total)
	}
	if _, ok := c.IndexEntry(id, "SameDir/old_file_060.txt"); ok {
		t.Fatal("stale SFTP IndexEntry survived reconnect")
	}
	lr, e := c.SearchIndex(IndexQuery{Device: id, Path: "SameDir", List: true, Offset: 0, Limit: 60})
	must(t, e)
	lr2, e := c.SearchIndex(IndexQuery{Device: id, Path: "SameDir", List: true, Offset: 60, Limit: 60})
	must(t, e)
	if lr.Total != 61 || len(lr.Items) != 60 || lr2.Total != 61 || len(lr2.Items) != 1 {
		t.Fatalf("SFTP 60/61 pagination after reconnect failed: %d/%d and %d/%d", len(lr.Items), lr.Total, len(lr2.Items), lr2.Total)
	}
	keep, e := c.SearchIndex(IndexQuery{Device: id, Q: "keep.txt"})
	must(t, e)
	if keep.Total != 1 {
		t.Fatalf("unrelated directory lost after reconnect: %d", keep.Total)
	}
}
