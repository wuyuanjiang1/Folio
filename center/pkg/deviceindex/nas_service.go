package deviceindex

import (
	"github.com/pkg/sftp"
	"net"
	"os"
	"path/filepath"
	"time"
)

// Admin-provisioned roots. The web app can send only an ID and a write flag.
type LocalRoot struct {
	ID, Name, Path, FSID string
	ReadOnly             bool
}
type RootCheck func(LocalRoot, *os.Root) (bool, error)

func (r LocalRoot) probe(check RootCheck) (LocalPool, *os.Root) {
	p := LocalPool{ID: r.ID, Name: r.Name, Path: r.Path}
	if real, e := filepath.EvalSymlinks(r.Path); e != nil || real != r.Path || !AllowedShareRoot(real) || filepath.Dir(real) == real {
		return p, nil
	}
	root, e := os.OpenRoot(r.Path)
	if e != nil {
		return p, nil
	}
	writable, e := check(r, root)
	if e != nil {
		root.Close()
		return p, nil
	}
	stats, e := diskStats(r.Path)
	s, ok := asSpace(stats, "", map[uint64]int{})
	if e != nil || !ok {
		root.Close()
		return p, nil
	}
	p.Total = s.Total
	p.Free = s.Free
	p.Available = true
	p.CanWrite = writable && !r.ReadOnly
	return p, root
}
func serveNASClient(c net.Conn, roots []LocalRoot, check RootCheck) {
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	var req nasRequest
	if readFrame(c, &req) != nil {
		return
	}
	if req.ID == "" {
		pools := []LocalPool{}
		for _, v := range roots {
			p, root := v.probe(check)
			if root != nil {
				root.Close()
			}
			pools = append(pools, p)
		}
		sendFrame(c, pools)
		return
	}
	for _, v := range roots {
		if req.ID != v.ID {
			continue
		}
		p, root := v.probe(check)
		if root == nil {
			break
		}
		defer root.Close()
		if req.Writable && !p.CanWrite {
			break
		}
		if sendFrame(c, true) != nil {
			return
		}
		c.SetDeadline(time.Time{})
		a := &share{&storage{Root: root}, req.Writable}
		sv := sftp.NewRequestServer(timedConn{c}, sftp.Handlers{FileGet: a, FilePut: a, FileCmd: a, FileList: a})
		defer sv.Close()
		sv.Serve()
		return
	}
	sendFrame(c, false)
}
func ServeNAS(listener net.Listener, roots []LocalRoot, check RootCheck) error {
	if listener.Addr().Network() != "unix" || check == nil || len(roots) == 0 || len(roots) > 8 {
		return ErrDenied
	}
	seen := map[string]bool{}
	for _, r := range roots {
		if !validID.MatchString(r.ID) || seen[r.ID] || !filepath.IsAbs(r.Path) || filepath.Dir(r.Path) == r.Path || !safe(r.Name) {
			return ErrPath
		}
		seen[r.ID] = true
	}
	limit := make(chan struct{}, 64)
	for {
		c, e := listener.Accept()
		if e != nil {
			return e
		}
		select {
		case limit <- struct{}{}:
			go func() { defer func() { <-limit }(); serveNASClient(c, roots, check) }()
		default:
			c.Close()
		}
	}
}
