package deviceindex

import (
	"context"
	"encoding/json"
	"github.com/pkg/sftp"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

// Each volume has its own rooted filesystem and independent write capability.
// Only selected volumes appear under the synthetic top-level directory.
type Volume struct {
	Label, Path, Identity string
	Write                 bool
}
type volumeRoot struct {
	*share
	blocked []string
}
type volumeSet struct {
	roots   map[string]*volumeRoot
	mu      sync.Mutex
	pending map[string]bool
}
type labelDir string

func (n labelDir) Name() string       { return string(n) }
func (n labelDir) IsDir() bool        { return true }
func (n labelDir) Size() int64        { return 0 }
func (n labelDir) Sys() any           { return nil }
func (n labelDir) ModTime() time.Time { return time.Unix(1, 0) }
func (n labelDir) Mode() os.FileMode  { return os.ModeDir | 0555 }
func (m *volumeSet) close() {
	for _, a := range m.roots {
		a.r.Close()
	}
}
func newVolumes(vs []Volume, protected []string) (*volumeSet, error) {
	m := &volumeSet{roots: map[string]*volumeRoot{}, pending: map[string]bool{}}
	fail := func(e error) (*volumeSet, error) { m.close(); return nil, e }
	for i, v := range vs {
		if !safe(v.Label) || !filepath.IsAbs(v.Path) {
			return fail(ErrPath)
		}
		base, e := filepath.EvalSymlinks(v.Path)
		if e != nil || !strings.EqualFold(base, filepath.Clean(v.Path)) {
			return fail(ErrChanged)
		}
		for _, old := range vs[:i] {
			if strings.EqualFold(old.Label, v.Label) || inside(old.Path, base) || inside(base, old.Path) {
				return fail(ErrPath)
			}
		}
		root, e := os.OpenRoot(base)
		if e != nil {
			return fail(e)
		}
		a := &volumeRoot{share: &share{&storage{Root: root}, v.Write}}
		m.roots[v.Label] = a
		if runtime.GOOS == "darwin" && base == "/" && v.Write {
			// The sealed root is not writable. Recycle on the user data volume
			// using the private client directory, never at the volume root.
			config, err := os.UserConfigDir()
			if err != nil || !filepath.IsAbs(config) {
				return fail(ErrDenied)
			}
			rel, err := filepath.Rel(base, filepath.Join(config, "Cloudreve Desktop Link", trash))
			if err != nil || !filepath.IsLocal(rel) {
				return fail(ErrDenied)
			}
			a.r.recycleDir = filepath.ToSlash(rel)
			a.blocked = append(a.blocked, strings.ToLower(path.Dir(a.r.recycleDir)))
		}
		if runtime.GOOS == "darwin" {
			base = strings.ToLower(base)
		}
		for _, p := range protected {
			if p == "" {
				continue
			}
			if runtime.GOOS == "darwin" {
				p = strings.ToLower(p)
			}
			if inside(p, base) {
				return fail(ErrDenied)
			}
			if inside(base, p) {
				rel, _ := filepath.Rel(base, p)
				a.blocked = append(a.blocked, strings.ToLower(filepath.ToSlash(rel)))
			}
		}
	}
	if len(m.roots) == 0 {
		return fail(ErrDenied)
	}
	return m, nil
}
func (l *Link) ServeVolumes(ctx context.Context, code string, vs []Volume, protected []string, save func(Link) error, ready func()) error {
	m, e := newVolumes(vs, protected)
	if e != nil {
		return e
	}
	defer m.close()
	return l.serveWithRoots(ctx, code, save, ready, sftp.Handlers{FileGet: m, FilePut: m, FileCmd: m, FileList: m}, vs, protected)
}
func (a *volumeRoot) allowed(name string, change bool) bool {
	p := strings.ToLower(strings.Trim(name, "/"))
	for _, block := range a.blocked {
		if p == block || strings.HasPrefix(p, block+"/") || change && strings.HasPrefix(block, p+"/") {
			return false
		}
	}
	return true
}
func splitVolume(p string) (string, string, error) {
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return "", "", nil
	}
	label, rel, _ := strings.Cut(p, "/")
	if label != trash && !safe(label) {
		return "", "", ErrPath
	}
	if _, err := sharedPath(rel); err != nil || strings.HasPrefix(rel, "/") {
		return "", "", ErrPath
	}
	if label != trash && (rel == trash || strings.HasPrefix(rel, trash+"/")) {
		return "", "", ErrPath
	}
	return label, rel, nil
}
func (m *volumeSet) route(p string, change bool) (*volumeRoot, string, error) {
	label, rel, e := splitVolume(p)
	if e != nil {
		return nil, "", e
	}
	if label == trash {
		id, rest, _ := strings.Cut(rel, "/")
		if len(id) != 32 || !validID.MatchString(id) || (rest != "" && rest != "info.json" && rest != "data") {
			return nil, "", ErrPath
		}
		for _, a := range m.roots {
			if !a.write {
				continue
			}
			if st, e := inspect(a.r, path.Join(a.bin(), id)); e == nil && st.IsDir() {
				return a, path.Join(trash, rel), nil
			}
		}
		return nil, "", os.ErrNotExist
	}
	a := m.roots[label]
	if a == nil {
		return nil, "", os.ErrNotExist
	}
	if change && (!a.write || rel == "") || !a.allowed(rel, change) {
		return nil, "", os.ErrPermission
	}
	return a, rel, nil
}
func (m *volumeSet) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	label, rel, e := splitVolume(req.Filepath)
	if e != nil {
		return nil, e
	}
	if label == trash && len(rel) == 32 {
		m.mu.Lock()
		pending := m.pending[rel]
		m.mu.Unlock()
		if pending && (req.Method == "Stat" || req.Method == "Lstat") {
			return files{labelDir(rel)}, nil
		}
	}
	if rel == "" {
		if label != "" && label != trash && m.roots[label] == nil {
			return nil, os.ErrNotExist
		}
		if req.Method == "Stat" || req.Method == "Lstat" {
			return files{labelDir(label)}, nil
		}
		if req.Method != "List" {
			return nil, os.ErrPermission
		}
		var ls files
		if label == "" {
			for n := range m.roots {
				ls = append(ls, labelDir(n))
			}
			sort.Slice(ls, func(i, j int) bool { return ls[i].Name() < ls[j].Name() })
			return ls, nil
		}
		if label == trash {
			for _, a := range m.roots {
				if !a.write {
					continue
				}
				f, e := folder(a.r, a.bin())
				if e != nil {
					continue
				}
				items, err := f.Readdir(-1)
				f.Close()
				if err != nil {
					return nil, err
				}
				for _, x := range items {
					if x.IsDir() && len(x.Name()) == 32 && validID.MatchString(x.Name()) {
						ls = append(ls, x)
					}
				}
			}
			return ls, nil
		}
	}
	a, p, e := m.route(req.Filepath, false)
	if e != nil {
		return nil, e
	}
	ls, e := a.Filelist(&sftp.Request{Method: req.Method, Filepath: "/" + p})
	if e != nil {
		return nil, e
	}
	if req.Method != "List" {
		return ls, nil
	}
	out := files{}
	for _, f := range ls.(files) {
		if !a.allowed(path.Join(p, f.Name()), false) {
			continue
		}
		out = append(out, f)
	}
	return out, nil
}

// The SFTP server retains the original request for handle-based Stat and
// Seek. Translate paths on a fresh request so Fstat still sees the volume.
func volumeRequest(req *sftp.Request, rel string) *sftp.Request {
	return &sftp.Request{Method: req.Method, Filepath: "/" + rel, Flags: req.Flags, Attrs: req.Attrs}
}
func (m *volumeSet) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	a, p, e := m.route(req.Filepath, false)
	if e != nil {
		return nil, e
	}
	return a.Fileread(volumeRequest(req, p))
}

// Recycle metadata arrives before the rename. Route it to the original drive,
// so moves to the recycle bin stay on that filesystem.
type recordWriter struct {
	m   *volumeSet
	id  string
	buf []byte
}

func (w *recordWriter) WriteAt(p []byte, off int64) (int, error) {
	if off < 0 || off > 65536 || int(off)+len(p) > 65536 {
		return 0, ErrPath
	}
	n := int(off) + len(p)
	if n > len(w.buf) {
		w.buf = append(w.buf, make([]byte, n-len(w.buf))...)
	}
	return copy(w.buf[int(off):], p), nil
}
func (w *recordWriter) Close() error {
	var rec Recycled
	if json.Unmarshal(w.buf, &rec) != nil || rec.ID != w.id || !valid(rec.Path) {
		return ErrPath
	}
	a, _, e := w.m.route("/"+rec.Path, true)
	if e != nil {
		return e
	}
	bin := a.bin()
	if _, e = inspect(a.r, path.Dir(bin)); e != nil {
		return e
	}
	if _, e = a.r.Lstat(bin); os.IsNotExist(e) {
		if e = a.r.Mkdir(bin, 0700); e != nil && !os.IsExist(e) {
			return e
		}
	}
	if st, e := inspect(a.r, bin); e != nil || !st.IsDir() {
		return ErrPath
	}
	dir := path.Join(bin, w.id)
	if e = a.r.Mkdir(dir, 0700); e != nil {
		return e
	}
	return writeNew(a.r, path.Join(dir, "info.json"), strings.NewReader(string(w.buf)), int64(len(w.buf)), 0600)
}
func (m *volumeSet) Filewrite(req *sftp.Request) (io.WriterAt, error) {
	label, rel, e := splitVolume(req.Filepath)
	if e != nil {
		return nil, e
	}
	if label == trash {
		id, name, _ := strings.Cut(rel, "/")
		m.mu.Lock()
		ok := m.pending[id]
		delete(m.pending, id)
		m.mu.Unlock()
		if !ok || name != "info.json" {
			return nil, os.ErrPermission
		}
		return &recordWriter{m: m, id: id}, nil
	}
	a, p, e := m.route(req.Filepath, true)
	if e != nil {
		return nil, e
	}
	return a.Filewrite(volumeRequest(req, p))
}
func (m *volumeSet) Filecmd(req *sftp.Request) error {
	label, rel, e := splitVolume(req.Filepath)
	if e != nil {
		return e
	}
	if label == trash && req.Method == "Mkdir" {
		if rel == "" {
			return nil
		}
		if len(rel) != 32 || !validID.MatchString(rel) {
			return ErrPath
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		if len(m.pending) > 1024 || m.pending[rel] {
			return os.ErrExist
		}
		m.pending[rel] = true
		return nil
	}
	a, p, e := m.route(req.Filepath, true)
	if e != nil {
		return e
	}
	local := volumeRequest(req, p)
	if req.Method == "Rename" {
		b, q, e := m.route(req.Target, true)
		if e != nil {
			return e
		}
		if a != b {
			return os.ErrPermission
		}
		local.Target = "/" + q
	}
	return a.Filecmd(local)
}
