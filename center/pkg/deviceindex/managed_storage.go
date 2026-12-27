package deviceindex

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/pkg/sftp"
)

// A storage adapter receives only IDs and modes by inventory index. Local paths
// never arrive from the hub. Each actual subtree has its own os.Root and trash.
type ManagedRoot struct {
	Disk      ManagedDisk
	Paths     map[string]string // virtual absolute path on the disk -> physical local directory
	Protected []string
	Stats     func() (*sftp.StatVFS, error)
	Guards    map[string]func(string, os.FileInfo) bool
}
type managedStorage struct {
	roots    []ManagedRoot
	selected map[string]bool
	writable bool
	tree     map[string]map[string]bool
	routes   map[string]string
	volumes  *volumeSet
}

// The legacy request is a JSON array of LocalChoice. A scoped request is
// deliberately an object: a legacy adapter must reject it, never ignore the
// extra permissions and share the entire disk. No path can enter this frame.
type scopedRequest struct {
	Version  int           `json:"version"`
	Selected []LocalChoice `json:"selected"`
	Limits   []string      `json:"limits"`
}

func checkScopeLimits(disks []ManagedDisk, limits []string) bool {
	if len(limits) != len(disks) {
		return false
	}
	for i, p := range disks {
		if !validLimits(p, p.Limits) || !validLimits(p, limits[i]) {
			return false
		}
		for j := range p.Roots {
			mode, cap := limits[i][j], p.Limits[j]
			if mode != '-' && (cap == '-' || mode == 'w' && cap != 'w') {
				return false
			}
		}
	}
	return true
}

func (s *managedStorage) close() {
	if s.volumes != nil {
		s.volumes.close()
	}
}

func makeManaged(roots []ManagedRoot, selection []LocalChoice) (*managedStorage, error) {
	return makeScopedStorage(roots, selection, nil)
}

func makeScopedStorage(roots []ManagedRoot, selection []LocalChoice, limits []string) (*managedStorage, error) {
	s := &managedStorage{roots: roots, selected: map[string]bool{}, tree: map[string]map[string]bool{"/": {}}, routes: map[string]string{}}
	if selection == nil {
		return nil, ErrDenied
	}
	disks := make([]ManagedDisk, len(roots))
	for i, r := range roots {
		disks[i] = r.Disk
	}
	if !validateDisks(disks) {
		return nil, ErrPath
	}
	if limits != nil && !checkScopeLimits(disks, limits) {
		return nil, ErrDenied
	}
	chosen := map[string]bool{}
	for _, c := range selection {
		if _, exists := chosen[c.ID]; exists {
			return nil, ErrDenied
		}
		chosen[c.ID] = c.Writable
	}
	var vs []Volume
	guards := map[string]func(string, os.FileInfo) bool{}
	var protected []string
	for i, r := range roots {
		p := r.Disk
		write, ok := chosen[p.ID]
		if !ok {
			continue
		}
		delete(chosen, p.ID)
		if !p.Available || limits == nil && write && !p.CanWrite || r.Stats == nil {
			return nil, ErrDenied
		}
		modes := p.Limits
		if limits != nil {
			modes = limits[i]
		}
		if modes != "" && strings.Trim(modes, "-") == "" {
			continue
		}
		if _, e := r.Stats(); e != nil {
			return nil, ErrChanged
		}
		protected = append(protected, r.Protected...)
		for j, scope := range p.Roots {
			if modes != "" && modes[j] == '-' {
				continue
			}
			allowWrite := write && p.CanWrite && (modes == "" || modes[j] == 'w')
			s.selected[p.ID] = s.selected[p.ID] || allowWrite
			s.writable = s.writable || allowWrite
			physical := r.Paths[scope]
			if physical == "" {
				return nil, ErrDenied
			}
			prefix := "/" + p.Name + scope
			label := fmt.Sprintf("slot%d", len(vs))
			for previous := range s.routes {
				if previous == prefix || strings.HasPrefix(prefix, previous+"/") || strings.HasPrefix(previous, prefix+"/") {
					return nil, ErrDenied
				}
			}
			s.routes[prefix] = "/" + label
			vs = append(vs, Volume{Label: label, Path: physical, Write: allowWrite})
			if r.Guards != nil {
				guards[label] = r.Guards[scope]
				if guards[label] == nil {
					return nil, ErrDenied
				}
			}
			for cur := prefix; cur != "/"; cur = path.Dir(cur) {
				parent := path.Dir(cur)
				if s.tree[parent] == nil {
					s.tree[parent] = map[string]bool{}
				}
				s.tree[parent][path.Base(cur)] = true
			}
		}
	}
	if len(chosen) != 0 {
		return nil, ErrDenied
	}
	if len(vs) == 0 {
		return s, nil
	}
	var err error
	s.volumes, err = newVolumes(vs, protected)
	if err != nil {
		return nil, err
	}
	for label, guard := range guards {
		target := s.volumes.roots[label].r
		target.deny = guard
		if _, e := inspect(target, "."); e != nil {
			s.close()
			return nil, ErrChanged
		}
	}
	return s, nil
}

func (s *managedStorage) translate(p string) (string, error) {
	if s.volumes == nil || !strings.HasPrefix(p, "/") || path.Clean(p) != p {
		return "", os.ErrPermission
	}
	if p == "/"+trash || strings.HasPrefix(p, "/"+trash+"/") {
		return p, nil
	}
	for prefix, label := range s.routes {
		if p == prefix || strings.HasPrefix(p, prefix+"/") {
			return label + strings.TrimPrefix(p, prefix), nil
		}
	}
	return "", os.ErrPermission
}

func (s *managedStorage) request(req *sftp.Request) (*sftp.Request, error) {
	p, err := s.translate(req.Filepath)
	if err != nil {
		return nil, err
	}
	out := &sftp.Request{Method: req.Method, Filepath: p, Flags: req.Flags, Attrs: req.Attrs}
	if req.Method == "Rename" {
		out.Target, err = s.translate(req.Target)
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}
func (s *managedStorage) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	if s.volumes == nil && req.Filepath == "/"+trash {
		return nil, os.ErrNotExist
	}
	if children, ok := s.tree[req.Filepath]; ok {
		switch req.Method {
		case "Stat", "Lstat":
			return files{labelDir(path.Base(req.Filepath))}, nil
		case "List":
			ls := files{}
			for name := range children {
				ls = append(ls, labelDir(name))
			}
			sort.Slice(ls, func(i, j int) bool { return ls[i].Name() < ls[j].Name() })
			return ls, nil
		}
		return nil, os.ErrPermission
	}
	v, err := s.request(req)
	if err != nil {
		return nil, err
	}
	return s.volumes.Filelist(v)
}
func (s *managedStorage) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	v, err := s.request(req)
	if err != nil {
		return nil, err
	}
	return s.volumes.Fileread(v)
}
func (s *managedStorage) Filewrite(req *sftp.Request) (io.WriterAt, error) {
	if !s.writable {
		return nil, os.ErrPermission
	}
	v, err := s.request(req)
	if err != nil {
		return nil, err
	}
	dst, err := s.volumes.Filewrite(v)
	if w, ok := dst.(*recordWriter); ok {
		w.mapPath = s.translate
	}
	return dst, err
}
func (s *managedStorage) Filecmd(req *sftp.Request) error {
	if !s.writable {
		return os.ErrPermission
	}
	v, err := s.request(req)
	if err != nil {
		return err
	}
	return s.volumes.Filecmd(v)
}
func (s *managedStorage) StatVFS(req *sftp.Request) (*sftp.StatVFS, error) {
	for _, r := range s.roots {
		p := r.Disk
		write, selected := s.selected[p.ID]
		if req.Filepath != capacityPath+p.ID && (!selected || req.Filepath != "/"+p.Name) {
			continue
		}
		if !p.Available || r.Stats == nil {
			return nil, os.ErrPermission
		}
		st, e := r.Stats()
		if e != nil || st == nil {
			return nil, os.ErrPermission
		}
		out := *st
		if !write {
			out.Flag |= 1
		}
		return &out, nil
	}
	return nil, os.ErrPermission
}

func managedClient(conn net.Conn, discover func() ([]ManagedRoot, error)) {
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(12 * time.Second))
	roots, e := discover()
	if e != nil {
		return
	}
	var disks []ManagedDisk
	for _, r := range roots {
		disks = append(disks, r.Disk)
	}
	if !validateDisks(disks) || sendFrame(conn, disks) != nil {
		return
	}
	var raw json.RawMessage
	if readFrame(conn, &raw) != nil || len(raw) == 0 {
		return
	}
	var agent *managedStorage
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if raw[0] == '[' {
		var selected []LocalChoice
		if dec.Decode(&selected) != nil {
			return
		}
		agent, e = makeManaged(roots, selected)
	} else {
		var req scopedRequest
		if dec.Decode(&req) != nil || req.Version != 1 || req.Limits == nil {
			return
		}
		agent, e = makeScopedStorage(roots, req.Selected, req.Limits)
	}
	if e != nil {
		sendFrame(conn, false)
		return
	}
	defer agent.close()
	if sendFrame(conn, true) != nil {
		return
	}
	conn.SetDeadline(time.Time{})
	server := sftp.NewRequestServer(timedConn{conn}, sftp.Handlers{FileGet: agent, FilePut: agent, FileCmd: agent, FileList: agent})
	defer server.Close()
	server.Serve()
}

func ServeManagedStorage(listener net.Listener, discover func() ([]ManagedRoot, error)) error {
	if listener.Addr().Network() != "unix" || discover == nil {
		return ErrDenied
	}
	slots := make(chan struct{}, 6)
	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		select {
		case slots <- struct{}{}:
			go func() { defer func() { <-slots }(); managedClient(conn, discover) }()
		default:
			conn.Close()
		}
	}
}
