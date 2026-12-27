// Copyright (c) 2026 IsletDrive contributors. MIT.
package deviceindex

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"sync"
	"time"
)

// The auxiliary channel is tied to one authenticated storage connection.
// It accepts instructions only from the already pinned coordinator. Older
// coordinators do not advertise this ALPN, so the normal link is unchanged.
func (l Link) startLAN(parent context.Context, tag string, open lanOpen) func() {
	ctx, cancel := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		backoff := time.Second
		for ctx.Err() == nil {
			if !l.controlLAN(ctx, tag, open) {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff = min(backoff*2, time.Minute)
		}
	}()
	return func() { cancel(); <-done }
}

func (l Link) controlLAN(ctx context.Context, tag string, open lanOpen) bool {
	cfg := l.tlsConfig()
	cfg.NextProtos = []string{lanControlProtocol}
	dial := tls.Dialer{Config: cfg, NetDialer: &net.Dialer{Timeout: 4 * time.Second}}
	conn, err := dial.DialContext(ctx, "tcp", l.Address)
	if err != nil {
		// A fast reconnect can outlive a network transition. Retry only
		// transport failures. Leave unsupported ALPN or pin failures alone.
		var op *net.OpError
		return ctx.Err() == nil && (errors.Is(err, io.EOF) ||
			errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, context.DeadlineExceeded) ||
			errors.As(err, &op) && (op.Op == "dial" || op.Op == "read" || op.Op == "write"))
	}
	defer conn.Close()
	if conn.(*tls.Conn).ConnectionState().NegotiatedProtocol != lanControlProtocol {
		return false
	}
	stopped := context.AfterFunc(ctx, func() { conn.Close() })
	defer stopped()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	// ALPN confirmed support, but this channel can arrive before the SFTP
	// handshake registers the matching storage session on the center.
	if sendFrame(conn, hello{ID: l.ID, Secret: l.Secret, LAN: tag}) != nil {
		return true
	}
	var ack string
	if readFrame(conn, &ack) != nil || ack != tag {
		return true
	}
	conn.SetDeadline(time.Time{})
	a := &lanAgent{open: open, entries: map[string]*lanReceiver{}, running: map[string]context.CancelFunc{}}
	a.control(ctx, conn)
	return true
}

func (a *lanAgent) control(parent context.Context, conn net.Conn) {
	ctx, cancel := context.WithCancel(parent)
	defer func() { cancel(); conn.Close(); a.wg.Wait() }()
	var mu sync.Mutex
	reply := func(r lanResult) {
		mu.Lock()
		defer mu.Unlock()
		conn.SetWriteDeadline(time.Now().Add(8 * time.Second))
		if writeLibraryFrame(conn, r, lanFrameLimit) != nil {
			conn.Close()
		}
	}
	slots := make(chan struct{}, 8)
	for ctx.Err() == nil {
		var c lanCommand
		if readLibraryFrame(conn, &c, lanFrameLimit) != nil || !lanHex(c.ID, 32) {
			return
		}
		switch c.Op {
		case "stop":
			a.stop(c.Path)
			reply(lanResult{ID: c.ID, OK: true})
		case "result":
			a.mu.Lock()
			var result lanResult
			if r := a.entries[c.Path]; r != nil {
				result = r.result
			}
			a.mu.Unlock()
			result.ID = c.ID
			reply(result)
		case "arm":
			r := a.arm(ctx, c)
			r.ID = c.ID
			reply(r)
		case "read", "hash":
			select {
			case slots <- struct{}{}:
			default:
				reply(lanResult{ID: c.ID})
				continue
			}
			job, stop := context.WithCancel(ctx)
			a.mu.Lock()
			a.running[c.ID] = stop
			a.mu.Unlock()
			a.wg.Add(1)
			go func() {
				defer a.wg.Done()
				defer stop()
				defer func() { <-slots }()
				r := a.read(job, c, c.Op == "read", func(n int64) { reply(lanResult{ID: c.ID, Progress: n}) })
				a.mu.Lock()
				delete(a.running, c.ID)
				a.mu.Unlock()
				r.ID = c.ID
				reply(r)
			}()
		default:
			return
		}
	}
}
