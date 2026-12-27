package deviceindex

import (
	"encoding/hex"
	"strings"
)

// Authorization for one original submitter. The wire client never supplies
// these fields. A short-lived connection is not itself an authorization.
type DeliveryGrant struct{ Owner, Node, Proof string }

// Bind desktop work to a *generation* of the paired device's grants. Both
// disabling browsing and disabling copying retire it in the same ACL write.
// Reauthorizing the same device cannot resurrect even a paused upload.
func (c *Catalog) DeliveryDeviceGrant(id string) (DeliveryGrant, error) {
	h := c.hub
	if h == nil || id == "" || strings.Contains(id, "/") {
		return DeliveryGrant{}, ErrDenied
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.items[id] == nil || !h.explorer[id] || !h.explorer[copyGrant(id)] {
		return DeliveryGrant{}, ErrDenied
	}
	g := DeliveryGrant{Owner: "device/" + id}
	prefix := "send/" + id + "/"
	for k, v := range h.explorer {
		if v && strings.HasPrefix(k, prefix) && parcelKey(strings.TrimPrefix(k, prefix)) {
			g.Proof = strings.TrimPrefix(k, prefix)
			return g, nil
		}
	}
	g.Proof = key()
	h.explorer[prefix+g.Proof] = true
	if err := h.saveExplorer(); err != nil {
		delete(h.explorer, prefix+g.Proof)
		return DeliveryGrant{}, ErrDeliveryStorage
	}
	return g, nil
}

// Linux console logins are admin sessions independent of the desktop
// library switches. Explicit retirement still fences off earlier deliveries
// from this node. Persist that fence in the same ACL write, across restarts.
func nodeGrantPrefix(id string) string { return "node-send/" + id + "/" }

func (h *Hub) saveExplorerGrant(id string, enabled bool) error {
	if enabled {
		return h.saveExplorer()
	}
	return h.saveExplorerRetiring(id)
}

// Called under h.mu.
func (h *Hub) nodeGeneration(id string) string {
	prefix := nodeGrantPrefix(id)
	for k, v := range h.explorer {
		if v && strings.HasPrefix(k, prefix) {
			return strings.TrimPrefix(k, prefix)
		}
	}
	return ""
}

// Only the server attaches this generation, after authenticating a node login.
// The session verifier receives the original lookup proof without the suffix.
func (c *Catalog) DeliveryNodeGrant(g DeliveryGrant) (DeliveryGrant, error) {
	h := c.hub
	if h == nil || g.Node == "" || !strings.HasPrefix(g.Owner, "account/") || g.Proof == "" || strings.Contains(g.Proof, ":") {
		return DeliveryGrant{}, ErrDenied
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.items[g.Node] == nil {
		return DeliveryGrant{}, ErrDenied
	}
	if epoch := h.nodeGeneration(g.Node); epoch != "" {
		g.Proof += ":" + epoch
	}
	return g, nil
}

func (o *deliveryOutbox) authorized(g DeliveryGrant) bool {
	if g.Proof == "" || g.Owner == "" {
		return false
	}
	if id, ok := strings.CutPrefix(g.Owner, "device/"); ok {
		h := o.hub
		h.mu.Lock()
		defer h.mu.Unlock()
		return g.Node == "" && parcelKey(g.Proof) && h.items[id] != nil && h.explorer[id] && h.explorer[copyGrant(id)] && h.explorer["send/"+id+"/"+g.Proof]
	}
	if g.Node != "" {
		proof, epoch, _ := strings.Cut(g.Proof, ":")
		g.Proof = proof
		o.hub.mu.Lock()
		paired := o.hub.items[g.Node] != nil && epoch == o.hub.nodeGeneration(g.Node)
		o.hub.mu.Unlock()
		if !paired {
			return false
		}
	}
	return strings.HasPrefix(g.Owner, "account/") && o.session != nil && o.session(g.Owner, g.Node, g.Proof)
}

// A reconfigured device (including a new managed-disk plan) must never
// receive an older delivery intended for a different share.
func deliveryBinding(d *Device) string {
	if d == nil {
		return ""
	}
	return shareBinding(d, d.indexView().scope.Binding)
}

// Use the grant from the same index snapshot that resolved the path. A Link
// can reconnect with the same ID, volume label and paths on a different disk.
func (h IndexHit) deliveryBinding() string {
	return shareBinding(h.Device, h.shareTag)
}

// DestinationTag lets a client reject a different volume after an outage.
// Neither the local path nor the agent's original scope tag is disclosed.
func (h IndexHit) DestinationTag() string {
	if h.Device == nil {
		return ""
	}
	return chunkDigest([]byte("folio/receiver/v1\x00" + h.deliveryBinding()))
}

func shareBinding(d *Device, tag string) string {
	if d.remote != nil {
		base := hex.EncodeToString(d.cacheIdentity())
		if d.remote.spec.Kind == "agent" && tag != "" {
			return base + ":" + tag
		}
		return base
	}
	return chunkDigest([]byte("local\x00" + d.ID + "\x00" + d.Root))
}

// Use the last permission-filtered index when a receiver is offline.
// Actual writes still require a live directory and another scope check.
func DeliveryWritable(h IndexHit) bool {
	if h.Device == nil || !h.Entry.Dir || !validCopyTarget(h.Entry.Path) || !copyDeviceWritable(h.Device, h.Entry.Path) {
		return false
	}
	if h.Entry.Path == "" && h.Device.remote != nil && h.Device.remote.spec.Kind == "agent" && h.Last.IsZero() {
		return false
	}
	return true
}
