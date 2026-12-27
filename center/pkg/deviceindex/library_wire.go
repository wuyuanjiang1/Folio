// Copyright (c) 2026 IsletDrive contributors. MIT.
// Shared by the desktop workers and the Linux console. Keep the wire format
// identical on all clients. This ALPN never starts an agent filesystem.
package deviceindex

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"time"
)

const (
	libraryProtocol      = "islet-library/1"
	nodeLibraryProtocol  = "islet-node-library/1"
	LibraryRequestLimit  = (1 << 20) + (32 << 10) // 768 KiB data block in base64 + JSON framing
	libraryResponseLimit = 4 << 20
)

type libraryEnvelope struct {
	Session string
	Request json.RawMessage
}

type LibraryReply struct {
	Status int
	Data   json.RawMessage
	Error  string
}

func writeLibraryFrame(w io.Writer, v any, maxSize int) error {
	data, err := json.Marshal(v)
	if err != nil || len(data) > maxSize {
		return ErrPath
	}
	if err = binary.Write(w, binary.BigEndian, uint32(len(data))); err != nil {
		return err
	}
	n, err := w.Write(data)
	if err == nil && n != len(data) {
		return io.ErrShortWrite
	}
	return err
}

func readLibraryFrame(r io.Reader, v any, maxSize int) error {
	var n uint32
	if err := binary.Read(r, binary.BigEndian, &n); err != nil {
		return err
	}
	if n == 0 || uint64(n) > uint64(maxSize) {
		return ErrPath
	}
	data := make([]byte, n)
	if _, err := io.ReadFull(r, data); err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

// Library makes a single non-replayed call. The node session is never
// interchangeable with a browser session or with desktop viewer permission.
func (l Link) libraryRoundTrip(ctx context.Context, session string, payload json.RawMessage) (LibraryReply, error) {
	var reply LibraryReply
	if l.ID == "" || l.Pin == "" || len(l.Secret) != 64 {
		return reply, ErrUnpaired
	}
	if len(payload) > LibraryRequestLimit || !json.Valid(payload) {
		return reply, ErrPath
	}
	proto := libraryProtocol
	limit := 9 * time.Second
	if session != "" {
		if len(session) != 43 || l.Writable {
			return reply, ErrDenied
		}
		proto = nodeLibraryProtocol
		limit = 20 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	cfg := l.tlsConfig()
	cfg.NextProtos = []string{proto}
	dialer := tls.Dialer{Config: cfg, NetDialer: &net.Dialer{Timeout: 4 * time.Second}}
	tcp, err := dialer.DialContext(ctx, "tcp", l.Address)
	if err != nil {
		return reply, err
	}
	conn := tcp.(*tls.Conn)
	defer conn.Close()
	if conn.ConnectionState().NegotiatedProtocol != proto {
		return reply, errors.New("中心尚未支持文件索引，请先更新中心")
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.NetConn().Close() })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	if err = sendFrame(conn, hello{ID: l.ID, Secret: l.Secret, Writable: l.Writable}); err != nil {
		return reply, err
	}
	var ack string
	if err = readFrame(conn, &ack); err != nil {
		return reply, err
	}
	if ack != l.ID {
		return reply, ErrDenied
	}
	if err = writeLibraryFrame(conn, libraryEnvelope{Session: session, Request: payload}, LibraryRequestLimit+1024); err != nil {
		return reply, err
	}
	if err = readLibraryFrame(conn, &reply, libraryResponseLimit); err != nil {
		return LibraryReply{}, err
	}
	return reply, nil
}

// DesktopLibrary does not accept a session or a second path to a privileged operation.
func (l Link) DesktopLibrary(payload string) (json.RawMessage, error) {
	reply, err := l.Library(context.Background(), "", json.RawMessage(payload))
	if errors.Is(err, ErrDenied) {
		return nil, errors.New("尚未获得浏览授权，请在中心开启客户端浏览")
	}
	if errors.Is(err, ErrUnpaired) {
		return nil, errors.New("请先配对中心")
	}
	if err != nil {
		return nil, errors.New("无法连接文件索引，请检查网络或更新中心后重试")
	}
	if reply.Status != 200 || len(reply.Data) == 0 {
		if reply.Error != "" {
			return nil, errors.New(reply.Error)
		}
		return nil, errors.New("文件索引暂时不可用")
	}
	return reply.Data, nil
}
