package deviceindex

import (
	"crypto/ed25519"
	"crypto/rand"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A device can go offline between NewSession and the subsystem request in
// sftp.NewClient. The post-transfer refresh must not trap a copy worker.
func TestSFTPDisconnectBeforeSubsystem(t *testing.T) {
	cred := loadNewSFTPCred(t)
	srv, err := loadStartSFTPServer(t, t.TempDir(), 0, cred)
	must(t, err)
	t.Cleanup(srv.stop)
	spec := Spec{Host: "127.0.0.1", Port: srv.port, User: "loadtest", Password: cred.pass, Pin: cred.pin}
	client, _, err := spec.dial(false)
	must(t, err)
	defer client.Close()
	session, err := client.NewSession()
	must(t, err)

	srv.stop()
	_ = session.Wait() // Synchronize with closing the channel, independent of scheduler timing.
	done := make(chan error, 1)
	go func() { done <- session.RequestSubsystem("sftp") }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("unexpectedly opened an SFTP subsystem on a closed channel")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("SFTP setup did not return after disconnect")
	}
}

func TestDirectSFTP(t *testing.T) {
	secret := key()
	var logins atomic.Int32
	conf := &ssh.ServerConfig{PasswordCallback: func(conn ssh.ConnMetadata, b []byte) (*ssh.Permissions, error) {
		logins.Add(1)
		if conn.User() == "test" && string(b) == secret {
			return nil, nil
		}
		return nil, ErrDenied
	}}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	signer, err := ssh.NewSignerFromKey(priv)
	must(t, err)
	conf.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	defer ln.Close()
	dir := t.TempDir()
	must(t, os.Mkdir(filepath.Join(dir, "docs"), 0700))
	must(t, os.WriteFile(filepath.Join(dir, "docs", "旧文件.txt"), []byte("hello"), 0600))
	root, err := os.OpenRoot(filepath.Join(dir, "docs"))
	must(t, err)
	defer root.Close()
	h := testShare{&share{&storage{Root: root}, true}}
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
	must(t, c.initHub(vault))
	s := Spec{Name: "sftp", Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "test", Password: secret, Root: "/docs", Writable: true}
	pin, err := s.Probe()
	must(t, err)
	s.Pin = "mismatch"
	if s.Test() == nil || logins.Load() != 0 {
		t.Fatal("password sent before pin checked")
	}
	s.Pin = pin
	id, e := c.SaveSFTP(s)
	must(t, e)
	b, e := os.ReadFile(filepath.Join(vault, ".link.enc"))
	must(t, e)
	if strings.Contains(string(b), secret) {
		t.Fatal("plaintext password")
	}
	d := c.Find(id)
	waitLink(t, func() bool { return d.Info().Online })
	testRemote(t, c, d, local)
	must(t, c.RemoveRemote(id))
}
func TestAgentPolicy(t *testing.T) {
	root, e := os.OpenRoot(t.TempDir())
	must(t, e)
	defer root.Close()
	s := &share{r: &storage{Root: root}}
	if s.Filecmd(&sftp.Request{Method: "Mkdir", Filepath: "/no"}) == nil {
		t.Fatal("read only bypass")
	}
	for _, p := range []string{"/../out", "/dir/../../outside", "/.ssh/key", "/a\\b", "/x:y", "/.cloudreve-link.json"} {
		if _, err := sharedPath(p); err == nil {
			t.Fatal("path accepted", p)
		}
	}
}

type testShare struct{ *share }

func mapRequest(r *sftp.Request) *sftp.Request {
	r.Filepath = strings.TrimPrefix(r.Filepath, "/docs")
	if r.Filepath == "" {
		r.Filepath = "/"
	}
	r.Target = strings.TrimPrefix(r.Target, "/docs")
	return r
}
func (s testShare) Filecmd(r *sftp.Request) error { return s.share.Filecmd(mapRequest(r)) }
func (s testShare) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	return s.share.Filelist(mapRequest(r))
}
func (s testShare) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	return s.share.Fileread(mapRequest(r))
}
func (s testShare) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	return s.share.Filewrite(mapRequest(r))
}
