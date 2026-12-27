package deviceindex

import (
	"context"
	"errors"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Spec struct {
	ID, Kind, Name, Host, User, Password, Root, Pin, Hash string
	Port                                                  int
	Writable                                              bool
}
type remote struct {
	spec    Spec
	mu      sync.Mutex
	agent   *sftp.Client
	revoked bool
}
type storage struct {
	recycleDir string // local-only location for the virtual recycle bin on macOS
	*os.Root
	local   net.Conn
	client  *sftp.Client
	session *ssh.Client
	base    string
}
type timedConn struct{ net.Conn }

func (t timedConn) Read(b []byte) (int, error) {
	t.SetReadDeadline(time.Now().Add(2 * time.Minute))
	return t.Conn.Read(b)
}
func (t timedConn) Write(b []byte) (int, error) {
	t.SetWriteDeadline(time.Now().Add(time.Minute))
	return t.Conn.Write(b)
}
func (s Spec) dial(probe bool) (*ssh.Client, string, error) {
	if s.Port < 1 || s.Port > 65535 || strings.TrimSpace(s.Host) == "" || strings.ContainsAny(s.Host, "/ \r\n\t") {
		return nil, "", ErrPath
	}
	addr := net.JoinHostPort(strings.Trim(s.Host, "[]"), strconv.Itoa(s.Port))
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return nil, "", err
	}
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	var fingerprint string
	cfg := &ssh.ClientConfig{User: s.User, HostKeyCallback: func(_ string, _ net.Addr, k ssh.PublicKey) error {
		fingerprint = ssh.FingerprintSHA256(k)
		if probe || fingerprint != s.Pin {
			return ErrDenied
		}
		return nil
	}}
	if !probe {
		cfg.Auth = []ssh.AuthMethod{ssh.Password(s.Password)}
	}
	timeout := time.AfterFunc(10*time.Second, func() { conn.Close() })
	defer timeout.Stop()
	c, ch, req, err := ssh.NewClientConn(timedConn{conn}, addr, cfg)
	if err != nil {
		conn.Close()
		if probe && fingerprint != "" {
			return nil, fingerprint, nil
		}
		return nil, "", err
	}
	conn.SetDeadline(time.Now().Add(2 * time.Minute))
	return ssh.NewClient(c, ch, req), fingerprint, nil
}
func (r *remote) connect() (*storage, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.revoked {
		return nil, ErrDenied
	}
	if r.spec.Kind == "local" {
		return localClient(r.spec)
	}
	if r.spec.Kind == "agent" {
		if r.agent == nil {
			return nil, ErrChanged
		}
		return &storage{client: r.agent, base: "/"}, nil
	}
	sess, _, err := r.spec.dial(false)
	if err != nil {
		return nil, err
	}
	cl, err := sftp.NewClient(sess)
	if err != nil {
		sess.Close()
		return nil, err
	}
	base, err := cl.RealPath(r.spec.Root)
	if err != nil || !path.IsAbs(base) || path.Clean(base) != base || base == "/" && r.spec.Writable {
		sess.Close()
		return nil, ErrPath
	}
	return &storage{session: sess, client: cl, base: base}, nil
}
func (s Spec) Probe() (string, error) { _, p, e := s.dial(true); return p, e }
func (s *Spec) Test() error {
	s.Kind = "sftp"
	s.Hash = ""
	s.ID = ""
	s.Root = strings.ReplaceAll(s.Root, "\\", "/")
	if len(s.Root) > 1 && s.Root[1] == ':' {
		s.Root = "/" + s.Root
	}
	if s.User == "" || s.Password == "" || s.Pin == "" || s.Root == "" {
		return ErrPath
	}
	r, e := (&remote{spec: *s}).connect()
	if e != nil {
		return e
	}
	defer r.Close()
	_, e = r.client.ReadDir(r.base)
	if e == nil {
		s.Root = r.base
	}
	return e
}
func (r *storage) Close() error {
	if r.local != nil {
		return r.local.Close()
	}
	if r.Root != nil {
		return r.Root.Close()
	}
	if r.session != nil {
		return r.session.Close()
	}
	return nil
}
func (r *storage) at(p string) string { return path.Join(r.base, p) }
func (r *storage) Lstat(p string) (os.FileInfo, error) {
	if r.Root != nil {
		return r.Root.Lstat(p)
	}
	if !fs.ValidPath(p) || strings.ContainsAny(p, "\\\x00") {
		return nil, ErrPath
	}
	return r.client.Lstat(r.at(p))
}
func (r *storage) Stat(p string) (os.FileInfo, error) {
	if r.Root != nil {
		return r.Root.Stat(p)
	}
	return r.Lstat(p)
}

type fileReader interface {
	io.ReadSeekCloser
	Stat() (os.FileInfo, error)
}

func (r *storage) Open(p string) (fileReader, error) {
	if r.Root != nil {
		return r.Root.Open(p)
	}
	st, e := inspect(r, p)
	if e != nil || !st.Mode().IsRegular() {
		return nil, ErrPath
	}
	return r.client.Open(r.at(p))
}

type fileWriter interface {
	io.WriteCloser
	Sync() error
}
type outFile struct {
	*sftp.File
	syncable bool
}

func (f outFile) Sync() error {
	if f.syncable {
		return f.File.Sync()
	}
	return nil
}
func (r *storage) OpenFile(p string, flags int, mode os.FileMode) (fileWriter, error) {
	if r.Root != nil {
		return r.Root.OpenFile(p, flags, mode)
	}
	if _, e := inspect(r, path.Dir(p)); e != nil {
		return nil, e
	}
	f, e := r.client.OpenFile(r.at(p), flags)
	if e != nil {
		return nil, e
	}
	_, ok := r.client.HasExtension("fsync@openssh.com")
	return outFile{f, ok}, nil
}
func (r *storage) ReadFile(p string) ([]byte, error) {
	f, e := r.Open(p)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, 65537))
}
func (r *storage) Mkdir(p string, m os.FileMode) error {
	if r.Root != nil {
		return r.Root.Mkdir(p, m)
	}
	if _, e := inspect(r, path.Dir(p)); e != nil {
		return e
	}
	e := r.client.Mkdir(r.at(p))
	if e != nil {
		if _, check := r.Lstat(p); check == nil {
			return os.ErrExist
		}
	}
	return e
}
func (r *storage) Remove(p string) error {
	if r.Root != nil {
		return r.Root.Remove(p)
	}
	st, e := inspect(r, p)
	if e != nil {
		return e
	}
	if st.IsDir() {
		return r.client.RemoveDirectory(r.at(p))
	}
	return r.client.Remove(r.at(p))
}
func (r *storage) RemoveAll(p string) error {
	if r.Root != nil {
		return r.Root.RemoveAll(p)
	}
	if !strings.HasPrefix(path.Base(p), ".cloudreve-part-") {
		return ErrPath
	}
	var clean func(string) error
	clean = func(cur string) error {
		st, e := inspect(r, cur)
		if e != nil {
			return e
		}
		if st.IsDir() {
			ls, e := r.client.ReadDir(r.at(cur))
			if e != nil {
				return e
			}
			for _, f := range ls {
				if !safe(f.Name()) {
					return ErrPath
				}
				if e = clean(path.Join(cur, f.Name())); e != nil {
					return e
				}
			}
		}
		return r.Remove(cur)
	}
	return clean(p)
}

type directory struct {
	*os.File
	r *storage
	p string
}

func (d *directory) Close() error {
	if d.File != nil {
		return d.File.Close()
	}
	return nil
}
func (d *directory) ReadDir(n int) ([]os.DirEntry, error) {
	if d.File != nil {
		return d.File.ReadDir(n)
	}
	files, e := d.r.client.ReadDir(d.r.at(d.p))
	if e != nil {
		return nil, e
	}
	out := make([]os.DirEntry, len(files))
	for i, f := range files {
		out[i] = fs.FileInfoToDirEntry(f)
	}
	return out, nil
}

type download struct {
	fileReader
	r *storage
}

func (f download) Close() error { defer f.r.Close(); return f.fileReader.Close() }
func (d *Device) openRemote(entry Entry) (io.ReadSeekCloser, error) {
	r, err := d.root()
	if err != nil {
		return nil, err
	}
	f, err := r.Open(entry.Path)
	if err != nil {
		r.Close()
		return nil, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() != entry.Size || !st.ModTime().Equal(entry.Modified) {
		f.Close()
		r.Close()
		return nil, ErrChanged
	}
	return download{f, r}, nil
}

// Load only requested directories. Search is the only recursive operation.
func (d *Device) readRemote(ctx context.Context, parent string, recursive bool) (*snapshot, error) {
	r, err := d.root()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	if parent != "" {
		st, e := inspect(r, parent)
		if e != nil || !st.IsDir() {
			return nil, ErrPath
		}
	}
	s := &snapshot{Last: time.Now().UTC()}
	dirs := map[string]bool{}
	var walk func(string) error
	walk = func(p string) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		ls, e := r.client.ReadDirContext(ctx, r.at(p))
		if e != nil {
			return e
		}
		for _, st := range ls {
			if !safe(st.Name()) || (!st.IsDir() && !st.Mode().IsRegular()) {
				continue
			}
			name := path.Join(p, st.Name())
			s.Entries = append(s.Entries, Entry{name, st.IsDir(), st.Size(), st.ModTime().UTC()})
			if st.IsDir() {
				dirs[name] = true
				if recursive {
					if e = walk(name); e != nil {
						return e
					}
				}
			}
		}
		return nil
	}
	if err = walk(parent); err != nil {
		return nil, err
	}
	d.mu.RLock()
	old := d.data
	d.mu.RUnlock()
	if parent == "" {
		d.updateSpace(r, s)
	} else {
		s.Spaces = old.Spaces
	}
	prefix := ""
	if parent != "" {
		prefix = parent + "/"
	}
	for _, e := range old.Entries {
		rel, ok := strings.CutPrefix(e.Path, prefix)
		part, _, sub := strings.Cut(rel, "/")
		if !ok || (!recursive && sub && dirs[path.Join(parent, part)]) {
			s.Entries = append(s.Entries, e)
		}
	}
	sort.Slice(s.Entries, func(i, j int) bool {
		a, b := s.Entries[i], s.Entries[j]
		if a.Dir != b.Dir {
			return a.Dir
		}
		return a.Path < b.Path
	})
	s.build()
	return s, nil
}
func (d *Device) Browse(ctx context.Context, parent, q string) {
	if d.remote == nil || parent != "" && !valid(parent) {
		return
	}
	d.scanLock.Lock()
	defer d.scanLock.Unlock()
	s, err := d.readRemote(ctx, parent, strings.TrimSpace(q) != "")
	if ctx.Err() != nil {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if err == nil {
		d.data = s
		d.online = true
	} else if !errors.Is(err, ErrPath) {
		d.online = false
	}
}
