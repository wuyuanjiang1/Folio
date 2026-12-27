package deviceindex

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"github.com/pkg/sftp"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

type Link struct {
	Address, Pin, ID, Secret, Folder string
	Writable                         bool
}

var ErrUnpaired = errors.New("配对码无效、已过期或设备已被断开")

func (l *Link) Run(file, code string, ready func()) error {
	if code == "" {
		b, e := os.ReadFile(file)
		if e != nil {
			return e
		}
		if json.Unmarshal(b, l) != nil || l.ID == "" || len(l.Secret) != 64 {
			return ErrUnpaired
		}
	}
	folder, e := filepath.Abs(l.Folder)
	if e != nil {
		return e
	}
	folder, e = filepath.EvalSymlinks(folder)
	if e != nil {
		return e
	}
	cfg, e := filepath.Abs(file)
	if e != nil {
		return e
	}
	parent, e := filepath.EvalSymlinks(filepath.Dir(cfg))
	if e != nil {
		return e
	}
	home, _ := os.UserHomeDir()
	if !AllowedShareRoot(folder) || filepath.Dir(folder) == folder || inside(folder, parent) || home != "" && inside(folder, home) {
		return errors.New("请共享单独的资料文件夹，不能共享整个卷、用户目录或配对配置目录")
	}
	if code == "" && folder != l.Folder {
		return errors.New("共享路径已变化，请重新确认目录")
	}
	l.Folder = folder
	root, e := os.OpenRoot(folder)
	if e != nil {
		return e
	}
	defer root.Close()

	a := &share{&storage{Root: root}, l.Writable}
	return l.serve(context.Background(), code, func(link Link) error {
		b, err := json.Marshal(link)
		if err != nil {
			return err
		}
		return atomicWrite(file, b)
	}, ready, sftp.Handlers{FileGet: a, FilePut: a, FileCmd: a, FileList: a})
}
func (l *Link) serve(ctx context.Context, code string, save func(Link) error, ready func(), handlers sftp.Handlers) error {
	return l.serveWithRoots(ctx, code, save, ready, handlers, nil, nil)
}

// Bind the cached names to this exact set of shares and exclusions. Only
// an opaque tag crosses the wire; the host never needs local paths or
// volume identifiers. Older centers ignore the optional hello field.
func (l Link) indexScope(volumes []Volume, protected []string) string {
	if l.Folder == "" && len(volumes) == 0 {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(l.Secret))
	if err := json.NewEncoder(mac).Encode([]any{"folio-shares/v1", l.Folder, l.Writable, volumes, protected}); err != nil {
		return ""
	}
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (l *Link) serveWithRoots(ctx context.Context, code string, save func(Link) error, ready func(), handlers sftp.Handlers, volumes []Volume, protected []string) error {
	var token string
	if code != "" {
		parts := strings.Split(code, "|")
		if len(parts) != 3 || len(parts[1]) != 43 || len(parts[2]) != 32 {
			return ErrUnpaired
		}
		l.Address, l.Pin, token = parts[0], parts[1], parts[2]
		l.Secret = key() + key()

	} else if l.ID == "" || len(l.Secret) != 64 {
		return ErrUnpaired
	}
	cfgTLS := l.tlsConfig()
	conn, e := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", l.Address, cfgTLS)
	if e != nil {
		return e
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	conn.SetDeadline(time.Now().Add(15 * time.Second))
	lanTag := key() + key()
	if e = sendFrame(conn, hello{LAN: lanTag, ID: l.ID, Secret: l.Secret, Token: token, Writable: l.Writable, IndexScope: l.indexScope(volumes, protected)}); e != nil {
		return e
	}
	var id string
	if e = readFrame(conn, &id); e != nil {
		return e
	}
	if id == "" || l.ID != "" && l.ID != id {
		return ErrUnpaired
	}
	if code != "" {
		l.ID = id
		if e = save(*l); e != nil {
			return e
		}
	}
	conn.SetDeadline(time.Time{})
	server := sftp.NewRequestServer(timedConn{conn}, handlers)
	defer server.Close()
	stopLAN := l.startLAN(ctx, lanTag, lanHandlers(handlers))
	defer stopLAN()
	ready()
	return server.Serve()
}

type share struct {
	r     *storage
	write bool
}

func sharedPath(p string) (string, error) {
	p = strings.TrimPrefix(p, "/")
	if p == "" {
		return ".", nil
	}
	if !fs.ValidPath(p) || blockedLocation(p) {
		return "", ErrPath
	}
	for i, n := range strings.Split(p, "/") {
		if safe(n) || i == 0 && n == trash || strings.HasPrefix(n, ".cloudreve-part-") && len(n) == 48 && validID.MatchString(n[16:]) {
			continue
		}
		return "", ErrPath
	}
	return p, nil
}

type files []os.FileInfo

func (ls files) ListAt(dst []os.FileInfo, off int64) (int, error) {
	if off < 0 || off >= int64(len(ls)) {
		return 0, io.EOF
	}
	n := copy(dst, ls[off:])
	if n < len(dst) {
		return n, io.EOF
	}
	return n, nil
}
func (a *share) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	p, e := sharedPath(req.Filepath)
	if e != nil {
		return nil, e
	}
	switch req.Method {
	case "Stat", "Lstat":
		if _, e = inspect(a.r, path.Dir(p)); e != nil {
			return nil, e
		}
		f, e := inspect(a.r, p)
		if e != nil {
			return nil, e
		}
		return files{f}, nil
	case "List":
		f, e := folder(a.r, p)
		if e != nil {
			return nil, e
		}
		defer f.Close()
		ls, e := f.Readdir(-1)
		if e != nil {
			return nil, e
		}
		out := make(files, 0, len(ls))
		for _, it := range ls {
			child := path.Join(p, it.Name())
			if unsafeEntry(it) || !permittedInternal(child) || a.r.deny != nil && a.r.deny(child, it) {
				continue
			}
			// The private recycle store is only queried through its own paths.
			if p == "." && it.Name() == trash {
				continue
			}
			out = append(out, it)
		}
		return out, nil
	}
	return nil, os.ErrPermission
}
func (a *share) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	p, e := sharedPath(req.Filepath)
	if e != nil {
		return nil, e
	}
	st, e := inspect(a.r, p)
	if e != nil || !st.Mode().IsRegular() {
		return nil, ErrPath
	}
	f, e := a.r.Open(p)
	if e != nil {
		return nil, e
	}
	return f.(io.ReaderAt), nil
}

type synced struct{ *os.File }

func (f synced) Close() error {
	e := f.Sync()
	ce := f.File.Close()
	if e != nil {
		return e
	}
	return ce
}
func (a *share) Filewrite(req *sftp.Request) (io.WriterAt, error) {
	flags := req.Pflags()
	if !a.write || !flags.Creat || !flags.Excl || !flags.Write || flags.Read || flags.Trunc || flags.Append {
		return nil, os.ErrPermission
	}
	p, e := sharedPath(req.Filepath)
	if e != nil {
		return nil, e
	}
	if _, e = inspect(a.r, path.Dir(p)); e != nil {
		return nil, e
	}
	f, e := a.r.Root.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return nil, e
	}
	return synced{f}, nil
}
func (a *share) Filecmd(req *sftp.Request) error {
	if !a.write {
		return os.ErrPermission
	}
	p, e := sharedPath(req.Filepath)
	if e != nil || p == "." {
		return ErrPath
	}
	if _, e = inspect(a.r, path.Dir(p)); e != nil {
		return e
	}
	switch req.Method {
	case "Rename":
		to, e := sharedPath(req.Target)
		if e != nil || to == "." {
			return ErrPath
		}
		if _, e = inspect(a.r, p); e != nil {
			return e
		}
		return publish(a.r, p, to)
	case "Mkdir":
		if protectedContainer(p) {
			return ErrDenied
		}
		return a.r.Mkdir(p, 0700)
	case "Rmdir", "Remove":
		if !strings.HasPrefix(p, trash+"/") && !strings.Contains("/"+p, "/.cloudreve-part-") {
			return os.ErrPermission
		}
		return a.r.Remove(p)
	}
	return os.ErrPermission
}

func (l Link) tlsConfig() *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS13, InsecureSkipVerify: true, // Explicit pin replaces the system trust store for the private hub.
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 || digest(cs.PeerCertificates[0].Raw) != l.Pin {
				return errors.New("中心机证书与配对记录不符")
			}
			cert := cs.PeerCertificates[0]
			roots := x509.NewCertPool()
			roots.AddCert(cert)
			_, err := cert.Verify(x509.VerifyOptions{DNSName: "cloudreve-link.local", Roots: roots})
			return err
		}}
}
