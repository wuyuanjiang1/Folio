package deviceindex

import (
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Spec struct {
	Plan                                                  *DiskPlan `json:"diskPlan,omitempty"`
	ID, Kind, Name, Host, User, Password, Root, Pin, Hash string
	Port                                                  int
	Writable                                              bool
}
type remote struct {
	lan     *lanPeer
	lanTag  string
	spec    Spec
	mu      sync.Mutex
	agent   *sftp.Client
	disks   []ManagedDisk
	revoked bool
}
type storage struct {
	capture *relocationIndex // only used by the owner of an exclusive write
	*os.Root
	deny    func(string, os.FileInfo) bool
	local   net.Conn
	client  *sftp.Client
	session *ssh.Client
	base    string
	agentCl *sftp.Client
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
	revoked, agent := r.revoked, r.agent
	r.mu.Unlock()
	if revoked {
		return nil, ErrDenied
	}
	if r.spec.Kind == "agent" {
		if agent == nil {
			return nil, ErrChanged
		}
		return &storage{client: agent, base: "/", agentCl: agent}, nil
	}
	// Never hold remote.mu across a socket handshake. Removal and policy
	// changes must be able to revoke a connection whose peer is unreachable.
	if r.spec.Kind == "local" {
		s, err := localClient(r.spec)
		if err != nil {
			return nil, err
		}
		return r.ready(s)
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
	if err != nil || !path.IsAbs(base) || path.Clean(base) != base || !allowedSFTPRoot(base) || base == "/" && r.spec.Writable {
		sess.Close()
		return nil, ErrPath
	}
	return r.ready(&storage{session: sess, client: cl, base: base})
}
func (r *remote) ready(s *storage) (*storage, error) {
	r.mu.Lock()
	revoked := r.revoked
	r.mu.Unlock()
	if revoked {
		_ = s.Close()
		return nil, ErrDenied
	}
	return s, nil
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
	if r.agentCl != nil {
		// Shared agent client belongs to the session loop; do not close it here.
		r.agentCl = nil
		return nil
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
	if !permittedInternal(filepath.ToSlash(p)) {
		return nil, ErrDenied
	}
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
		name := filepath.ToSlash(p)
		st, err := inspect(r, name)
		if err != nil {
			return nil, err
		}
		if !st.Mode().IsRegular() {
			return nil, ErrDenied
		}
		f, err := r.Root.Open(p)
		if err != nil {
			return nil, err
		}
		opened, err := f.Stat()
		if err != nil || !os.SameFile(st, opened) || unsafeOpenFile(f) {
			f.Close()
			return nil, ErrDenied
		}
		return f, nil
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
	if !permittedInternal(p) || protectedContainer(p) {
		return nil, ErrDenied
	}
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
	if !permittedInternal(p) || protectedContainer(p) {
		return ErrDenied
	}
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
	if !permittedInternal(p) || protectedContainer(p) {
		return ErrDenied
	}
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
	if !permittedInternal(p) || !strings.HasPrefix(path.Base(p), ".cloudreve-part-") {
		return ErrDenied
	}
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
