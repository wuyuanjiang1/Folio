package deviceindex

import (
	"context"
	"encoding/json"
	"net"
	"sync"
	"time"
)

// A library request cannot nominate its own owner. The identity and lifetime
// of the grant come from the pinned connection and the current hub record.
type LibraryPeer struct {
	ID      string
	Node    bool
	Allowed func() bool
	CanCopy func() bool
}
type LibraryHandler func(context.Context, LibraryPeer, string, json.RawMessage) LibraryReply

func (c *Catalog) SetLibraryHandler(handler LibraryHandler) {
	if h := c.hub; h != nil {
		h.mu.Lock()
		h.libraryHandler = handler
		var hooks []func(string)
		if handler == nil {
			if h.libraryEpoch == nil {
				h.libraryEpoch = make(map[string]uint64)
			}
			for id := range h.items {
				h.libraryEpoch[id]++
			}
			for conn := range h.libraryPeers {
				_ = conn.SetDeadline(time.Now())
				go conn.Close()
			}
			for _, fn := range h.libraryRevokeHooks {
				hooks = append(hooks, fn)
			}
		}
		h.mu.Unlock()
		// Detaching the library handler revokes all outstanding paired
		// sessions, so no queued/paused copy may keep running on them.
		for _, fn := range hooks {
			fn("")
		}
	}
}

// RegisterLibraryRevokeHook installs the callback invoked whenever paired
// library/copy grants are retired (SetTransfer off, SetExplorer off, device
// removal, or SetLibraryHandler(nil)). It is fired outside h.mu
// so it can safely call into a CopyQueue (RevokeOwner or Tasks).
func (c *Catalog) RegisterLibraryRevokeHook(fn func(string)) func() {
	if fn == nil {
		return func() {}
	}
	h := c.hub
	if h == nil {
		return func() {}
	}
	h.mu.Lock()
	if h.libraryRevokeHooks == nil {
		h.libraryRevokeHooks = make(map[uint64]func(string))
	}
	h.libraryRevokeSeq++
	id := h.libraryRevokeSeq
	h.libraryRevokeHooks[id] = fn
	h.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			h.mu.Lock()
			delete(h.libraryRevokeHooks, id)
			h.mu.Unlock()
		})
	}
}

// A slash can never be part of an agent ID. Keeping both grants in the same
// atomic file prevents restoring copy access by toggling browsing off and on.
func copyGrant(id string) string { return "copy/" + id }

func (c *Catalog) SetTransfer(id string, enabled bool) error {
	h := c.hub
	if h == nil {
		return ErrDenied
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.items[id]
	if d == nil || d.remote.spec.Kind != "agent" || (enabled && !h.explorer[id]) {
		return ErrDenied
	}
	key := copyGrant(id)
	old := h.explorer[key]
	if old == enabled {
		return nil
	}
	if enabled {
		h.explorer[key] = true
	} else {
		delete(h.explorer, key)
	}
	if err := h.saveExplorerGrant(id, enabled); err != nil {
		if old {
			h.explorer[key] = true
		} else {
			delete(h.explorer, key)
		}
		return err
	}
	if !enabled {
		h.retireLibrary(id)
	}
	return nil
}

// Caller holds h.mu. Each RPC uses a short-lived connection. Work belongs
// to the paired device and survives a transport disconnect, but revoking
// access must invalidate its original grant even after reauthorization.
func (h *Hub) retireLibrary(id string) {
	if h.libraryEpoch != nil {
		h.libraryEpoch[id]++
	}
	for conn, viewer := range h.libraryPeers {
		if viewer == id {
			_ = conn.SetDeadline(time.Now())
			go conn.Close()
		}
	}
	for _, fn := range h.libraryRevokeHooks {
		// owner IDs for paired viewers are "device/"+id (see httpui principal).
		// The queue also rechecks admin grants issued through this specific node.
		f := fn
		go f("device/" + id)
	}
}

func (h *Hub) attachLibrary(conn net.Conn, a hello, node bool) (LibraryHandler, LibraryPeer) {
	var peer LibraryPeer
	if a.ID == "" || a.Token != "" || len(a.Secret) != 64 || node && a.Writable {
		return nil, peer
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	agent := h.items[a.ID]
	if h.libraryHandler == nil || agent == nil || agent.remote.spec.Kind != "agent" || agent.remote.spec.Hash != digest([]byte(a.Secret)) ||
		agent.remote.spec.Writable != a.Writable || (!node && !h.explorer[a.ID]) {
		return nil, peer
	}
	count := 0
	for _, id := range h.libraryPeers {
		if id == a.ID {
			count++
		}
	}
	if count >= 12 || len(h.libraryPeers) >= 128 {
		return nil, peer
	}
	h.libraryPeers[conn] = a.ID
	id, epoch := a.ID, h.libraryEpoch[a.ID]
	valid := func(write bool) bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.libraryHandler == nil || h.items[id] != agent || h.libraryEpoch[id] != epoch {
			return false
		}
		return node || (h.explorer[id] && (!write || h.explorer[copyGrant(id)]))
	}
	peer = LibraryPeer{ID: id, Node: node, Allowed: func() bool { return valid(false) }, CanCopy: func() bool { return valid(true) }}
	return h.libraryHandler, peer
}

func (h *Hub) serveLibrary(conn net.Conn, a hello, node bool) {
	handler, peer := h.attachLibrary(conn, a, node)
	if handler == nil {
		_ = sendFrame(conn, "")
		return
	}
	defer func() { h.mu.Lock(); delete(h.libraryPeers, conn); h.mu.Unlock() }()
	if sendFrame(conn, peer.ID) != nil {
		return
	}
	var envelope libraryEnvelope
	if readLibraryFrame(conn, &envelope, LibraryRequestLimit+1024) != nil || !peer.Allowed() ||
		node && len(envelope.Session) != 43 || !node && envelope.Session != "" || len(envelope.Request) > LibraryRequestLimit {
		return
	}
	deadline := time.Now().Add(19 * time.Second)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	_ = conn.SetDeadline(deadline)
	reply := handler(ctx, peer, envelope.Session, envelope.Request)
	if peer.Allowed() {
		_ = writeLibraryFrame(conn, reply, libraryResponseLimit)
	}
}
