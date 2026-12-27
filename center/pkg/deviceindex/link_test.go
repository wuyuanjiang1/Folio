package deviceindex

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func waitLink(t *testing.T, fn func() bool) {
	t.Helper()
	for i := 0; i < 120; i++ {
		if fn() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("timeout waiting for link")
}
func TestLinkLifecycle(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c, local, _ := writablePair(t)
	dir := t.TempDir()
	must(t, c.initHub(dir))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	addr := c.hub.listener.Addr().String()
	_, _, e := net.SplitHostPort(addr)
	must(t, e)
	code, id, e := c.Invite("配对测试", addr)
	must(t, e)
	folder := t.TempDir()
	must(t, os.WriteFile(filepath.Join(folder, "旧文件.txt"), []byte("hello"), 0600))
	file := filepath.Join(t.TempDir(), "config.json")
	agent := &Link{Folder: folder, Writable: true}
	done := make(chan error, 1)
	go func() { done <- agent.Run(file, code, func() {}) }()
	ctx := context.Background()
	waitLink(t, func() bool {
		select {
		case err := <-done:
			t.Fatal(err)
		default:
		}
		return c.Find(id) != nil && c.Find(id).Info().Online
	})
	d := c.Find(id)
	replay := &Link{Folder: folder}
	if e = replay.Run(file+"2", code, func() {}); !errors.Is(e, ErrUnpaired) {
		t.Fatal("code replay", e)
	}
	t.Log("paired, single use verified")
	testRemote(t, c, d, local)
	b, e := os.ReadFile(filepath.Join(folder, "旧文件.txt"))
	must(t, e)
	if string(b) != "hello" {
		t.Fatal("original changed")
	}
	d.remote.mu.Lock()
	d.remote.agent.Close()
	d.remote.mu.Unlock()
	<-done
	waitLink(t, func() bool { return !d.Info().Online })
	c.hub.listener.Close()
	t.Setenv("CR_LINK_LISTEN", addr)
	c2, _, _ := writablePair(t)
	must(t, c2.initHub(dir))
	defer c2.hub.listener.Close()
	agent = &Link{}
	go func() { done <- agent.Run(file, "", func() {}) }()
	d2 := c2.Find(id)
	waitLink(t, func() bool { return d2 != nil && d2.Info().Online })
	must(t, c2.RemoveRemote(id))
	<-done
	if e = agent.Run(file, "", func() {}); !errors.Is(e, ErrUnpaired) {
		t.Fatal("revocation failed", e)
	}
	if e = d2.Upload(ctx, "", "x", 1, strings.NewReader("1")); e == nil {
		t.Fatal("revoked")
	}
	t.Log("restart, reconnect, revoke verified")
}
func testRemote(t *testing.T, c *Catalog, d, local *Device) {
	t.Helper()
	ctx := context.Background()
	d.Browse(ctx, "", "")
	ent, ok := d.Lookup("旧文件.txt")
	if !ok {
		ls, _ := d.List("", "", 0, 100)
		t.Fatal("remote lookup", ls)
	}
	f, e := d.Open(ent)
	must(t, e)
	b, e := io.ReadAll(f)
	must(t, e)
	f.Close()
	if string(b) != "hello" {
		t.Fatal("read")
	}
	must(t, d.Upload(ctx, "", "test.txt", 3, strings.NewReader("abc")))
	if d.Upload(ctx, "", "test.txt", 3, strings.NewReader("xxx")) == nil {
		t.Fatal("overwrite")
	}
	txt, v, e := d.Text("test.txt")
	must(t, e)
	if txt != "abc" {
		t.Fatal("text")
	}
	a := act(t, d, "test.txt", "edit")
	a.Version = v
	a.Text = "changed"
	must(t, c.Apply(ctx, d, a))
	must(t, c.Apply(ctx, d, Action{Op: "mkdir", Name: "目录"}))
	a = act(t, d, "test.txt", "copy")
	a.To = local.ID
	must(t, c.Apply(ctx, d, a))
	content(t, local, "test.txt", "changed")
	a = act(t, local, "test.txt", "move")
	a.Target = "目录"
	a.To = d.ID
	must(t, c.Apply(ctx, local, a))
	d.Browse(ctx, "目录", "")
	txt, _, e = d.Text("目录/test.txt")
	must(t, e)
	if txt != "changed" {
		t.Fatal("transfer")
	}
	a = act(t, d, "test.txt", "trash")
	must(t, c.Apply(ctx, d, a))
	ls, e := d.Trash()
	must(t, e)
	if len(ls) != 2 {
		t.Fatal("trash", ls)
	}
	for _, v := range ls {
		if v.Reason == "trash" {
			must(t, c.Apply(ctx, d, Action{Op: "restore", Record: v.ID}))
		}
	}
	txt, _, e = d.Text("test.txt")
	must(t, e)
	if txt != "changed" {
		t.Fatal("restore")
	}
	t.Log("download, upload, collision, edit, folder, bidirectional transfers, recycle and restore passed")
}
