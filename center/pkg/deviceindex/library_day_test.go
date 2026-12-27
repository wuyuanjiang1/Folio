package deviceindex

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pkg/sftp"
)

type countDirectoryLists struct {
	sftp.FileLister
	count atomic.Int64
}

func (s *countDirectoryLists) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	if req.Method == "List" {
		s.count.Add(1)
	}
	return s.FileLister.Filelist(req)
}

// Use the real catalog scheduler and SFTP protocol over a private pipe.
// Only the clock is virtual. A real timer firing once per 10 minutes would
// generate 144 complete traversals here, even if every byte was cached.
func TestIdlePolicyVirtualDay(t *testing.T) {
	cfg, local := fixture(t)
	cfg.IntervalSeconds = 300
	cfg.Devices[0].WatchChanges = true
	must(t, os.Mkdir(filepath.Join(local.Root, "folder"), 0700))
	synctest.Test(t, func(t *testing.T) {
		a, b := net.Pipe()
		h := sftp.InMemHandler()
		count := &countDirectoryLists{FileLister: h.FileList}
		h.FileList = count
		srv := sftp.NewRequestServer(b, h)
		go func() { defer srv.Close(); _ = srv.Serve() }()
		cl, err := sftp.NewClientPipe(a, a)
		must(t, err)
		defer cl.Close()
		must(t, cl.Mkdir("/folder"))
		c, err := New(cfg)
		must(t, err)
		d := newRemote(Spec{ID: "remote", Name: "NAS", Kind: "agent"})
		d.owner = c
		d.idx.connected = true
		d.remote.agent = cl
		c.hub = &Hub{items: map[string]*Device{d.ID: d}}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		c.Start(ctx)
		c.StartIndex(ctx)
		c.refreshRemote(d)
		time.Sleep(time.Second)
		synctest.Wait()
		if !d.Info().Online || !c.Devices[0].Info().Online {
			t.Fatal("initial root unavailable")
		}
		f, err := cl.Create("/folder/only-on-demand.txt")
		must(t, err)
		must(t, f.Close())

		if _, ok := d.Lookup("folder/only-on-demand.txt"); ok {
			t.Fatal("walk on connect")
		}
		local := c.Devices[0]
		must(t, os.WriteFile(filepath.Join(local.Root, "folder", "external.txt"), []byte("new"), 0600))
		beforeRemote, beforeLocal := d.indexView().snap, local.indexView().snap
		count.count.Store(0)
		time.Sleep(24*time.Hour + time.Second)
		synctest.Wait()
		t.Logf("24h virtual idle: directory LIST=%d, remote and local snapshots unchanged=%t", count.count.Load(), beforeLocal == local.indexView().snap && beforeRemote == d.indexView().snap)
		if count.count.Load() != 0 || beforeRemote != d.indexView().snap || beforeLocal != local.indexView().snap {
			t.Fatal("unrequested index refresh")
		}
		if _, ok := local.Lookup("folder/external.txt"); ok {
			t.Fatal("discovered an unvisited file while idle")
		}
		must(t, c.RequestIndex(""))
		time.Sleep(time.Second)
		synctest.Wait()
		if _, ok := local.Lookup("folder/external.txt"); !ok {
			t.Fatal("explicit refresh missed the local file")
		}
		if _, ok := d.Lookup("folder/only-on-demand.txt"); !ok || count.count.Load() != 2 {
			t.Fatal("explicit refresh must enumerate the two remote directories once", count.count.Load())
		}
		t.Logf("manual refresh: directory LIST=%d, both new files searchable", count.count.Load())
	})
}
