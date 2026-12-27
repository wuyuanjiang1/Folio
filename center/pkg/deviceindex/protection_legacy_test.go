package deviceindex

import (
	"context"
	"github.com/pkg/sftp"
	"io"
	"strings"
	"testing"
)

// The device end here is an ordinary memory SFTP server with NO path guard.
// The NAS should enforce its policy independently of client upgrades.
func TestGuardUnguardedProvider(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c, _, _ := writablePair(t)
	must(t, c.initHub(t.TempDir()))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	code, id, e := c.Invite("Generic device", c.hub.listener.Addr().String())
	must(t, e)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	l := Link{Writable: true}
	go func() { done <- l.serve(ctx, code, func(Link) error { return nil }, func() {}, sftp.InMemHandler()) }()
	waitLink(t, func() bool {
		select {
		case err := <-done:
			t.Fatal(err)
		default:
		}
		return c.Find(id) != nil && c.Find(id).Info().Online
	})
	d := c.Find(id)
	r := d.remote
	r.mu.Lock()
	raw := r.agent
	r.mu.Unlock()
	for _, dir := range []string{"/C", "/C/Windows", "/C/Users/user/AppData", "/C/Users/user/Desktop", "/C/data/.ssh", "/C/pictures"} {
		must(t, raw.MkdirAll(dir))
	}
	secret := []string{"C/Windows/info.txt", "C/Users/user/AppData/config.txt", "C/data/.ssh/id_rsa", "C/pictures/desktop.ini", "C/bootmgr"}
	good := "C/Users/user/Desktop/hello.txt"
	for _, p := range append(secret, good) {
		f, err := raw.Create("/" + p)
		must(t, err)
		_, err = io.WriteString(f, "plain")
		must(t, err)
		must(t, f.Close())
	}
	// Explicit indexing, not searching, asks the provider for its tree.
	must(t, c.RequestIndex(id))
	waitLink(t, func() bool { return !d.Info().Scanning })
	if !d.Info().Online || d.Info().Files != 1 {
		t.Fatalf("filtered count %d / %t", d.Info().Files, d.Info().Online)
	}
	for _, p := range secret {
		if _, ok := d.Lookup(p); ok {
			t.Fatal("lookup", p)
		}
		if f, e := d.Open(Entry{Path: p, Size: 5}); e == nil {
			f.Close()
			t.Fatal("opened", p)
		}
		if _, _, e := d.Text(p); e == nil {
			t.Fatal("preview", p)
		}
	}
	if a, n := d.List("", "info.txt", 0, 100); n != 0 || len(a) != 0 {
		t.Fatal("search exposed file")
	}
	d.Browse(ctx, "C/Windows", "")
	if !d.Info().Online {
		t.Fatal("a denied path must not take the device offline")
	}
	if err := d.Upload(ctx, "C/Windows", "new.txt", 3, strings.NewReader("abc")); err == nil {
		t.Fatal("unprotected upload")
	}
	for _, p := range []string{"C/data", "C/pictures"} {
		a := act(t, d, p, "rename")
		a.Name = "moved"
		if e := c.Apply(ctx, d, a); e == nil {
			t.Fatal("parent rename", p)
		}
	}
	for _, p := range secret {
		if _, e := raw.Stat("/" + p); e != nil {
			t.Fatal("changed", p)
		}
	}
	if v, _, e := d.Text(good); e != nil || v != "plain" {
		t.Fatalf("normal preview %q %v", v, e)
	}
	cancel()
	<-done
}
