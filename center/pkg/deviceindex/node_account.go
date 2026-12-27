package deviceindex

import (
	"context"
	"crypto/tls"
	"net"
	"time"
)

// Authentication uses a short, separate request on the paired TLS endpoint.
// It never takes over an agent's SFTP connection or accepts an invitation.
const nodeAccountProtocol = "islet-node-account/1"
const nodeAccountMax = 32 << 10

type NodeAccountRequest struct {
	Action   string
	Name     string `json:",omitempty"`
	Password string `json:",omitempty"`
	Session  string `json:",omitempty"`
}

type NodeAccountResult struct {
	Status  int
	Name    string `json:",omitempty"`
	Session string `json:",omitempty"`
}

type NodeAccountHandler func(nodeID string, request NodeAccountRequest) NodeAccountResult

// SetNodeAccounts installs the center-side account adapter. A catalog without
// an identity store cannot answer any console account request.
func (c *Catalog) SetNodeAccounts(fn NodeAccountHandler) {
	if h := c.hub; h != nil {
		h.mu.Lock()
		h.nodeAccounts = fn
		h.mu.Unlock()
	}
}

func (h *Hub) serveNodeAccount(conn net.Conn, peer hello) {
	if peer.ID == "" || peer.Token != "" || peer.Writable || h.authorize(peer) == nil {
		_ = sendFrame(conn, "")
		return
	}
	h.mu.Lock()
	fn := h.nodeAccounts
	h.mu.Unlock()
	if fn == nil || sendFrame(conn, peer.ID) != nil {
		return
	}
	var req NodeAccountRequest
	if readLimitedFrame(conn, &req, nodeAccountMax) != nil || h.authorize(peer) == nil {
		return
	}
	// The caller never selects the node ID used for session scoping.
	res := fn(peer.ID, req)
	if h.authorize(peer) != nil {
		_ = sendFrame(conn, res)
	}
}

// NodeAccount requires the paired center's pinned certificate and an explicit
// acknowledgment of our identity before any account data leaves the node.
func (l Link) NodeAccount(ctx context.Context, req NodeAccountRequest) (NodeAccountResult, error) {
	var res NodeAccountResult
	if l.Writable || l.Folder != "" || l.ID == "" || l.Pin == "" || len(l.Secret) != 64 {
		return res, ErrDenied
	}
	cfg := l.tlsConfig()
	cfg.NextProtos = []string{nodeAccountProtocol}
	dialer := tls.Dialer{Config: cfg, NetDialer: &net.Dialer{Timeout: 4 * time.Second}}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	c, err := dialer.DialContext(ctx, "tcp", l.Address)
	if err != nil {
		return res, err
	}
	conn := c.(*tls.Conn)
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.NetConn().Close() })
	defer stop()
	if conn.ConnectionState().NegotiatedProtocol != nodeAccountProtocol {
		return res, ErrDenied
	}
	if until, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(until)
	}
	if err = sendFrame(conn, hello{ID: l.ID, Secret: l.Secret}); err != nil {
		return res, err
	}
	var id string
	if err = readFrame(conn, &id); err != nil {
		return res, err
	}
	if id != l.ID {
		return res, ErrUnpaired
	}
	if err = sendLimitedFrame(conn, req, nodeAccountMax); err != nil {
		return res, err
	}
	err = readFrame(conn, &res)
	return res, err
}
