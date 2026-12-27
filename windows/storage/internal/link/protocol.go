// Wire constants match existing paired devices and their certificate pins.
package link

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"github.com/pkg/sftp"
	"io"
	"net"
	"os"
	"time"
)

func digest(b []byte) string {
	h := sha256.Sum256(b)
	return base64.RawURLEncoding.EncodeToString(h[:])
}

type hello struct {
	LAN               string `json:",omitempty"`
	ID, Secret, Token string
	IndexScope        string `json:",omitempty"`
	Writable          bool
}

func sendFrame(w io.Writer, v any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	if len(b) > 2048 {
		return ErrPath
	}
	if e = binary.Write(w, binary.BigEndian, uint16(len(b))); e != nil {
		return e
	}
	_, e = w.Write(b)
	return e
}
func readFrame(r io.Reader, v any) error {
	var n uint16
	if e := binary.Read(r, binary.BigEndian, &n); e != nil {
		return e
	}
	if n == 0 || n > 2048 {
		return ErrPath
	}
	b := make([]byte, n)
	if _, e := io.ReadFull(r, b); e != nil {
		return e
	}
	return json.Unmarshal(b, v)
}

const explorerProtocol = "cloudreve-explorer/1"
const explorerBusyReply = "!busy"

var ErrExplorerBusy = errors.New("设备浏览连接繁忙，请稍后重试")

// A deadline on the underlying connection also bounds uncancellable SFTP
// metadata requests. The mount sends a heartbeat every 15 seconds.
type explorerConn struct{ net.Conn }

func (c explorerConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if n > 0 {
		_ = c.SetReadDeadline(time.Now().Add(40 * time.Second))
	}
	return n, err
}
func (c explorerConn) Write(b []byte) (int, error) {
	_ = c.SetWriteDeadline(time.Now().Add(25 * time.Second))
	return c.Conn.Write(b)
}

func (l Link) OpenExplorer(ctx context.Context) (*sftp.Client, error) {
	if l.ID == "" || len(l.Secret) != 64 {
		return nil, ErrUnpaired
	}
	cfg := l.tlsConfig()
	cfg.NextProtos = []string{explorerProtocol}
	dialer := tls.Dialer{NetDialer: &net.Dialer{Timeout: 7 * time.Second}, Config: cfg}
	conn, err := dialer.DialContext(ctx, "tcp", l.Address)
	if err != nil {
		return nil, err
	}
	ok := false
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer func() {
		stop()
		if !ok {
			conn.Close()
		}
	}()
	if conn.(*tls.Conn).ConnectionState().NegotiatedProtocol != explorerProtocol {
		return nil, ErrDenied
	}
	conn.SetDeadline(time.Now().Add(8 * time.Second))
	if err = sendFrame(conn, hello{ID: l.ID, Secret: l.Secret}); err != nil {
		return nil, err
	}
	var id string
	if err = readFrame(conn, &id); err != nil {
		return nil, err
	}
	if id == explorerBusyReply {
		return nil, ErrExplorerBusy
	}
	if id != l.ID {
		return nil, ErrDenied
	}
	stream := explorerConn{conn}
	client, err := sftp.NewClientPipe(stream, stream, sftp.MaxConcurrentRequestsPerFile(16))
	if err != nil {
		return nil, err
	}
	ok = true
	return client, nil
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

func writeNew(r *storage, p string, src io.Reader, n int64, mode os.FileMode) error {
	if !permittedInternal(p) || protectedContainer(p) {
		return ErrDenied
	}
	f, err := r.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	count, err := io.Copy(f, src)
	if err == nil && count != n {
		err = io.ErrUnexpectedEOF
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		_ = r.Remove(p)
	}
	return err
}
