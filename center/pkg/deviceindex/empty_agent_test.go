package deviceindex

import (
	"context"
	"errors"
	"github.com/pkg/sftp"
	"os"
	"testing"
)

func TestEmptyAgentDenyRaw(t *testing.T) {
	v := emptyDevice{}
	for _, s := range []string{"/etc", "/.cloudreve-disks.json", "/var", "/mnt", "/media", "/home", "/tmp", ".", "..", "/../etc/passwd", "//", "/dev"} {
		for _, m := range []string{"List", "Stat", "Lstat", "Readlink", "StatVFS"} {
			if _, e := v.Filelist(&sftp.Request{Method: m, Filepath: s}); e == nil {
				t.Fatal(s, m)
			}
		}
	}
	for _, s := range []string{"/", "/etc/passwd", "/a", "/.cloudreve-trash"} {
		r := &sftp.Request{Filepath: s}
		if _, e := v.Fileread(r); !errors.Is(e, os.ErrPermission) {
			t.Fatal("read", s)
		}
		if _, e := v.Filewrite(r); !errors.Is(e, os.ErrPermission) {
			t.Fatal("write", s)
		}
		for _, op := range []string{"Mkdir", "Rmdir", "Link", "Symlink", "Rename", "Remove", "Setstat"} {
			r.Method = op
			if e := v.Filecmd(r); !errors.Is(e, os.ErrPermission) {
				t.Fatal(op, s)
			}
		}
	}
	for _, a := range []Link{{Folder: "/home"}, {Writable: true}} {
		if !errors.Is(a.ServeEmpty(context.Background(), "", nil, nil), ErrDenied) {
			t.Fatal("unsafe profile")
		}
	}
}
func TestEmptyAgentOnlineNoVolumes(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c, _, _ := writablePair(t)
	must(t, c.initHub(t.TempDir()))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	code, id, e := c.Invite("Linux node", c.hub.listener.Addr().String())
	must(t, e)
	var l Link
	for i := 0; i < 2; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan error, 1)
		invitation := ""
		if i == 0 {
			invitation = code
		}
		go func() {
			done <- l.ServeEmpty(ctx, invitation, func(v Link) error {
				if v.ID != id || v.Writable || v.Folder != "" {
					return ErrPath
				}
				return nil
			}, func() {})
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
		s := c.DeviceInfo(d)
		if s.Explorer || s.Writable || s.Files != 0 || s.Bytes != 0 || len(s.Spaces) != 0 {
			t.Fatal("nonempty device or privileges")
		}
		if v, n := d.List("", "", 0, 100); n != 0 || len(v) != 0 {
			t.Fatal("listed entries")
		}
		r := d.remote
		r.mu.Lock()
		cl := r.agent
		r.mu.Unlock()
		if st, e := cl.Stat("/"); e != nil || !st.IsDir() {
			t.Fatal("missing synthetic root", e)
		}
		if rows, e := cl.ReadDir("/"); e != nil || len(rows) != 0 {
			t.Fatal("nonempty", e)
		}
		if _, e := cl.StatVFS("/"); e == nil {
			t.Fatal("capacity leak")
		}
		if _, e := cl.Open("/etc/passwd"); e == nil {
			t.Fatal("readable")
		}
		if e := cl.Mkdir("/dummy"); e == nil {
			t.Fatal("writable")
		}
		cancel()
		<-done
		waitLink(t, func() bool { return !d.Info().Online })
	}
}
