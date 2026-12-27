// Copyright (c) 2026 IsletDrive contributors. MIT.
package deviceindex

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"io"
	"net"
	"os"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
)

// Reuse the running, authorized filesystem handlers. In particular no user
// selected folder is re-opened as a broader OS path for peer transfers.
type lanStore struct {
	read    func(string) (io.ReaderAt, error)
	create  func(string) (io.WriterAt, error)
	release func()
}
type lanOpen func(context.Context) (lanStore, error)

func lanHandlers(h sftp.Handlers) lanOpen {
	return func(context.Context) (lanStore, error) {
		if h.FileGet == nil {
			return lanStore{}, errLAN
		}
		return lanStore{read: func(p string) (io.ReaderAt, error) {
			return h.FileGet.Fileread(&sftp.Request{Method: "Get", Filepath: "/" + p, Flags: 1})
		}, create: func(p string) (io.WriterAt, error) {
			if h.FilePut == nil {
				return nil, os.ErrPermission
			}
			return h.FilePut.Filewrite(&sftp.Request{Method: "Put", Filepath: "/" + p, Flags: 2 | 8 | 32})
		}, release: func() {}}, nil
	}
}

func lanClose(f any) error {
	if c, ok := f.(io.Closer); ok {
		return c.Close()
	}
	return nil
}

type lanReceiver struct {
	id     string
	stop   context.CancelFunc
	result lanResult
}
type lanAgent struct {
	mu      sync.Mutex
	entries map[string]*lanReceiver
	running map[string]context.CancelFunc
	wg      sync.WaitGroup
	open    lanOpen
}

func (a *lanAgent) stop(id string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if r := a.entries[id]; r != nil {
		r.stop()
		delete(a.entries, id)
	}
	if cancel := a.running[id]; cancel != nil {
		cancel()
	}
}

// Permit only a normal share path or our generated private stage.
func lanPath(p string) bool {
	if p == "" || p == "." || strings.HasPrefix(p, "/") {
		return false
	}
	clean, err := sharedPath(p)
	if err != nil || clean != p {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if !strings.HasPrefix(part, ".") {
			continue
		}
		if !strings.HasPrefix(part, ".cloudreve-part-") || !lanHex(part[16:], 32) {
			return false
		}
	}
	return true
}
func lanPlan(c lanCommand) (int64, bool) {
	if !lanHex(c.ID, 32) || len(c.Files) == 0 || len(c.Files) > 2500 || !lanPath(c.Path) || !strings.HasPrefix(path.Base(c.Path), ".cloudreve-part-") || !lanHex(strings.TrimPrefix(path.Base(c.Path), ".cloudreve-part-"), 32) {
		return 0, false
	}
	var n int64
	for _, f := range c.Files {
		if f.Rel != "" && !valid(f.Rel) || f.Size < 0 || f.Size > lanMaxFile-n {
			return 0, false
		}
		n += f.Size
	}
	return n, n > 0
}

func (a *lanAgent) arm(ctx context.Context, c lanCommand) (res lanResult) {
	size, ok := lanPlan(c)
	if !ok {
		return
	}
	cert, err := lanCertificate()
	if err != nil {
		return
	}
	offer := &lanOffer{ID: c.ID, Secret: key() + key(), Size: size, Certificate: cert.Certificate[0]}
	networks := lanNetworks()
	var listeners []net.Listener
	for _, n := range networks {
		ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: n.addr})
		if err != nil {
			continue
		}
		listeners = append(listeners, ln)
		offer.Addresses = append(offer.Addresses, ln.Addr().String())
	}
	if len(listeners) == 0 {
		return
	}
	closeAll := func() {
		for _, ln := range listeners {
			ln.Close()
		}
	}
	a.mu.Lock()
	if len(a.entries) >= 8 || a.entries[c.ID] != nil || ctx.Err() != nil {
		a.mu.Unlock()
		closeAll()
		return
	}
	transfer, cancel := context.WithTimeout(ctx, 24*time.Hour)
	rec := &lanReceiver{id: c.ID, stop: cancel}
	a.entries[rec.id] = rec
	a.mu.Unlock()
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		defer cancel()
		defer func() {
			a.mu.Lock()
			if a.entries[rec.id] == rec {
				delete(a.entries, rec.id)
			}
			a.mu.Unlock()
		}()
		cfg := &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS13, NextProtos: []string{lanDataProtocol}}
		pending, stop := context.WithTimeout(transfer, 12*time.Second)
		ch := make(chan net.Conn)
		var accepting sync.WaitGroup
		for _, ln := range listeners {
			accepting.Add(1)
			go func() {
				defer accepting.Done()
				for attempts := 0; attempts < 12 && pending.Err() == nil; attempts++ {
					tcp, err := ln.Accept()
					if err != nil {
						return
					}
					if lanLocal(networks, tcp.RemoteAddr().(*net.TCPAddr).IP, tcp.LocalAddr().(*net.TCPAddr).IP) == nil {
						tcp.Close()
						continue
					}
					conn := tls.Server(tcp, cfg)
					conn.SetDeadline(time.Now().Add(2 * time.Second))
					var secret string
					if conn.HandshakeContext(pending) != nil || conn.ConnectionState().NegotiatedProtocol != lanDataProtocol || readFrame(conn, &secret) != nil || subtle.ConstantTimeCompare([]byte(secret), []byte(offer.Secret)) != 1 {
						tcp.Close()
						continue
					}
					select {
					case ch <- conn:
					case <-pending.Done():
						tcp.Close()
					}
					return
				}
			}()
		}
		var conn net.Conn
		select {
		case conn = <-ch:
		case <-pending.Done():
		}
		stop()
		closeAll()
		defer accepting.Wait()
		if conn == nil {
			return
		}
		closer := context.AfterFunc(transfer, func() { conn.Close() })
		defer closer()
		func() {
			defer conn.Close()
			fs, err := a.open(transfer)
			if err != nil {
				return
			}
			defer fs.release()
			if sendFrame(conn, c.ID) != nil {
				return
			}
			a.receive(transfer, rec, conn, fs, c, size)
		}()
		a.mu.Lock()
		ok := rec.result.OK
		a.mu.Unlock()
		if ok {
			// Give the sender time to verify its local source before sealing.
			select {
			case <-transfer.Done():
			case <-time.After(30 * time.Minute):
			}
		}
	}()
	return lanResult{OK: true, Offer: offer}
}

// Open the exact items in the center's manifest, including zero-byte files.
// No peer-specified length is allowed to extend a file or create a new path.
func (a *lanAgent) receive(ctx context.Context, r *lanReceiver, conn net.Conn, store lanStore, c lanCommand, total int64) {
	hashes := make([]string, 0, len(c.Files))
	stream := sha256.New()
	h := sha256.New()
	buf := make([]byte, lanChunk)
	var n int64
	var out io.WriterAt
	var offset int64
	index := 0
	defer func() {
		if out != nil {
			lanClose(out)
		}
	}()
	for index < len(c.Files) {
		conn.SetReadDeadline(time.Now().Add(100 * time.Second))
		var length uint32
		if binary.Read(conn, binary.BigEndian, &length) != nil || length == 0 || length > lanChunk || int64(length) > total-n {
			return
		}
		data := buf[:length]
		if _, err := io.ReadFull(conn, data); err != nil {
			return
		}
		left := data
		for index < len(c.Files) {
			if ctx.Err() != nil {
				return
			}
			f := c.Files[index]
			if len(left) == 0 && f.Size > 0 {
				break
			}
			if out == nil {
				name := path.Join(c.Path, "payload", f.Rel)
				var err error
				out, err = store.create(name)
				if err != nil || out == nil {
					return
				}
			}
			if f.Size > 0 {
				chunk := left[:min(int64(len(left)), f.Size-offset)]
				wrote, err := out.WriteAt(chunk, offset)
				if err != nil || wrote != len(chunk) {
					return
				}
				h.Write(chunk)
				stream.Write(chunk)
				left = left[wrote:]
				n += int64(wrote)
				offset += int64(wrote)
			}
			if offset == f.Size {
				err := lanClose(out)
				out = nil
				if err != nil {
					return
				}
				hashes = append(hashes, hex.EncodeToString(h.Sum(nil)))
				h.Reset()
				index++
				offset = 0
			}
		}
		if len(left) != 0 {
			return
		}
		if index == len(c.Files) {
			if n != total || ctx.Err() != nil {
				return
			}
			a.mu.Lock()
			r.result = lanResult{OK: true, Sum: hex.EncodeToString(stream.Sum(nil)), Hashes: hashes}
			a.mu.Unlock()
		}
		sum := sha256.Sum256(data)
		conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if _, err := conn.Write(sum[:]); err != nil {
			return
		}
	}
}

func (a *lanAgent) read(ctx context.Context, c lanCommand, push bool, tick func(int64)) lanResult {
	if len(c.Files) != 1 || c.Files[0].Size < 0 || !lanPath(c.Path) || push && !valid(c.Path) {
		return lanResult{}
	}
	size := c.Files[0].Size
	store, err := a.open(ctx)
	if err != nil {
		return lanResult{}
	}
	defer store.release()
	src, err := store.read(c.Path)
	if err != nil || src == nil {
		return lanResult{}
	}
	defer lanClose(src)
	var w *lanStream
	if push {
		if c.Offer == nil || c.Offer.Size != size {
			return lanResult{}
		}
		w, err = lanConnect(ctx, c.Offer)
		if err != nil {
			return lanResult{}
		}
		defer w.conn.Close()
		after := context.AfterFunc(ctx, func() { w.conn.Close() })
		defer after()
	}
	h := sha256.New()
	buf := make([]byte, lanChunk)
	var last time.Time
	for off := int64(0); off < size; {
		if ctx.Err() != nil {
			return lanResult{}
		}
		b := buf[:min(size-off, int64(len(buf)))]
		n, err := src.ReadAt(b, off)
		if n != len(b) || err != nil && err != io.EOF {
			return lanResult{}
		}
		h.Write(b)
		if w != nil {
			if _, err = w.chunk(b); err != nil {
				return lanResult{}
			}
		}
		off += int64(n)
		if time.Since(last) > 300*time.Millisecond {
			tick(off)
			last = time.Now()
		}
	}
	if n, err := src.ReadAt(buf[:1], size); n != 0 || err != io.EOF {
		return lanResult{}
	}
	return lanResult{OK: true, Sum: hex.EncodeToString(h.Sum(nil))}
}
