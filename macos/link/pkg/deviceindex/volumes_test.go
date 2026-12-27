package deviceindex

import (
	"context"
	"github.com/pkg/sftp"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVolumesThroughHub(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c, _, _ := writablePair(t)
	must(t, c.initHub(t.TempDir()))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	code, id, e := c.Invite("PC", c.hub.listener.Addr().String())
	must(t, e)
	dir, ro := t.TempDir(), t.TempDir()
	deny := filepath.Join(dir, "private")
	must(t, os.Mkdir(deny, 0700))
	l := &Link{Writable: true}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- l.ServeVolumes(ctx, code, []Volume{{Label: "D", Path: dir, Write: true}, {Label: "E", Path: ro}}, []string{deny}, func(Link) error { return nil }, func() {})
	}()
	waitLink(t, func() bool {
		select {
		case err := <-done:
			t.Fatal(err)
		default:
		}
		return c.Find(id) != nil && c.Find(id).Info().Online
	})
	d := c.Find(id)
	spaces := d.Info().Spaces
	if len(spaces) != 2 || spaces[0].Path != "D" || spaces[1].Path != "E" || spaces[0].Total == 0 || spaces[0].Free > spaces[0].Total || spaces[0].Disk != spaces[1].Disk {
		t.Fatalf("invalid or duplicate space: %+v", spaces)
	}
	for _, p := range []string{"", "E", "D/private"} {
		if d.Upload(ctx, p, "test.txt", 2, strings.NewReader("ab")) == nil {
			t.Fatal("invalid write", p)
		}
	}
	must(t, d.Upload(ctx, "D", "test.txt", 3, strings.NewReader("one")))
	d.Browse(ctx, "D", "")
	t.Run("DownloadWithDrivePrefix", func(t *testing.T) {
		entry, ok := d.Lookup("D/test.txt")
		if !ok {
			t.Fatal("file missing from index")
		}
		reader, err := d.Open(entry)
		if err != nil {
			t.Fatalf("indexed, online=%t, failed at open: %v", d.Info().Online, err)
		}
		defer reader.Close()
		n, err := reader.Seek(0, io.SeekEnd)
		must(t, err)
		if n != 3 {
			t.Fatalf("size: %d", n)
		}
		_, err = reader.Seek(0, io.SeekStart)
		must(t, err)
		buf, err := io.ReadAll(reader)
		must(t, err)
		if string(buf) != "one" {
			t.Fatal("unexpected download data")
		}
	})
	_, v, e := d.Text("D/test.txt")
	must(t, e)
	a := act(t, d, "D/test.txt", "edit")
	a.Version = v
	a.Text = "two"
	must(t, c.Apply(ctx, d, a))
	d.Browse(ctx, "D", "")
	a = act(t, d, "D/test.txt", "trash")
	must(t, c.Apply(ctx, d, a))
	ls, e := d.Trash()
	must(t, e)
	if len(ls) != 2 {
		t.Fatal("trash", ls)
	}
	for _, rec := range ls {
		if rec.Reason == "trash" {
			must(t, c.Apply(ctx, d, Action{Op: "restore", Record: rec.ID}))
		}
	}
	b, e := os.ReadFile(filepath.Join(dir, "test.txt"))
	must(t, e)
	if string(b) != "two" {
		t.Fatal("restore")
	}
	cancel()
	<-done
}
func TestVolumeGuard(t *testing.T) {
	root := t.TempDir()
	p := filepath.Join(root, "program", "app")
	must(t, os.MkdirAll(p, 0700))
	m, e := newVolumes([]Volume{{Label: "盘", Path: root, Write: true}}, []string{p})
	must(t, e)
	defer m.close()
	for _, n := range []string{"/盘/program", "/盘/program/app", "/盘/../out", "/盘/.cloudreve-link.json", "/盘/.cloudreve-trash", "/盘"} {
		if e := m.Filecmd(&sftp.Request{Method: "Rename", Filepath: n, Target: "/盘/x"}); e == nil {
			t.Fatal("rename", n)
		}
	}
}
