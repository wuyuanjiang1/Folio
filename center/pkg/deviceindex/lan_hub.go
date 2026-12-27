package deviceindex

import (
	"context"
	"io"
	"net"
	"sync"
	"time"
)

// A control stream is valid for one specific authenticated filesystem session.
// Reconnecting the agent detaches the previous stream and all unsealed writers.
type lanPeer struct {
	conn  net.Conn
	done  chan struct{}
	mu    sync.Mutex
	write sync.Mutex
	wait  map[string]chan lanResult
}

func (p *lanPeer) send(c lanCommand) error {
	p.write.Lock()
	defer p.write.Unlock()
	select {
	case <-p.done:
		return errLAN
	default:
	}
	p.conn.SetWriteDeadline(time.Now().Add(4 * time.Second))
	if err := writeLibraryFrame(p.conn, c, lanFrameLimit); err != nil {
		p.conn.Close()
		return err
	}
	return nil
}
func (p *lanPeer) stop(id string) {
	if p != nil && id != "" {
		_ = p.send(lanCommand{ID: key(), Op: "stop", Path: id})
	}
}
func (p *lanPeer) call(ctx context.Context, c lanCommand, progress func(int64)) (lanResult, error) {
	var empty lanResult
	if p == nil || ctx.Err() != nil {
		return empty, errLAN
	}
	if c.ID == "" {
		c.ID = key()
	}
	ch := make(chan lanResult, 4)
	p.mu.Lock()
	if len(p.wait) >= 16 || p.wait[c.ID] != nil {
		p.mu.Unlock()
		return empty, errLAN
	}
	p.wait[c.ID] = ch
	p.mu.Unlock()
	defer func() { p.mu.Lock(); delete(p.wait, c.ID); p.mu.Unlock() }()
	if p.send(c) != nil {
		return empty, errLAN
	}
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	for {
		select {
		case r := <-ch:
			if r.Progress > 0 {
				timer.Reset(20 * time.Second)
				if progress != nil {
					progress(r.Progress)
				}
				continue
			}
			if !r.OK {
				return empty, errLAN
			}
			return r, nil
		case <-p.done:
			return empty, errLAN
		case <-timer.C:
			p.stop(c.ID)
			return empty, errLAN
		case <-ctx.Done():
			p.stop(c.ID)
			return empty, ctx.Err()
		}
	}
}
func (p *lanPeer) serve() {
	defer close(p.done)
	for {
		var r lanResult
		if readLibraryFrame(p.conn, &r, lanFrameLimit) != nil {
			return
		}
		p.mu.Lock()
		ch := p.wait[r.ID]
		p.mu.Unlock()
		if ch == nil {
			continue
		}
		select {
		case ch <- r:
		default:
			if r.Progress == 0 {
				return
			}
		}
	}
}

func (h *Hub) attachLAN(conn net.Conn, a hello) {
	if !lanHex(a.LAN, 64) || !lanHex(a.Secret, 64) || a.Token != "" || a.ID == "" {
		return
	}
	h.mu.Lock()
	d := h.items[a.ID]
	h.mu.Unlock()
	if d == nil || d.remote == nil {
		return
	}
	r := d.remote
	p := &lanPeer{conn: conn, done: make(chan struct{}), wait: map[string]chan lanResult{}}
	r.mu.Lock()
	if r.revoked || r.spec.Kind != "agent" || r.agent == nil || r.spec.Hash != digest([]byte(a.Secret)) || r.lanTag != a.LAN || r.lan != nil {
		r.mu.Unlock()
		return
	}
	if sendFrame(conn, a.LAN) != nil {
		r.mu.Unlock()
		return
	}
	conn.SetDeadline(time.Time{})
	r.lan = p
	r.mu.Unlock()
	p.serve()
	r.mu.Lock()
	if r.lan == p {
		r.lan = nil
	}
	r.mu.Unlock()
}
func (d *Device) peer() *lanPeer {
	if d == nil || d.remote == nil {
		return nil
	}
	r := d.remote
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.agent == nil || r.revoked {
		return nil
	}
	return r.lan
}
func (r *remote) changeLAN(tag string) io.Closer {
	var old io.Closer
	if r.lan != nil {
		old = r.lan.conn
	}
	r.lan = nil
	r.lanTag = tag
	return old
}
