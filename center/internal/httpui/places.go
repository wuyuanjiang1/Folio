package httpui

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"

	"isletdrive.local/core/internal/identity"
	di "isletdrive.local/core/pkg/deviceindex"
)

type placeView struct {
	Device   string `json:"device"`
	Path     string `json:"path"`
	Name     string `json:"name"`
	Label    string `json:"label"`
	Title    string `json:"title"`
	Online   bool   `json:"online"`
	Writable bool   `json:"writable"`
}

type placesReply struct {
	Self        string      `json:"self"`
	Admin       bool        `json:"admin"`
	CanTransfer bool        `json:"canTransfer"`
	QueueKey    string      `json:"queueKey,omitempty"`
	Generation  string      `json:"generation,omitempty"`
	Inboxes     []placeView `json:"inboxes"`
	Pins        []placeView `json:"pins"`
}

// Generation is the paired desktop's current delivery grant generation. The
// raw DeliveryDeviceGrant proof never leaves the center: rotating or retiring
// that grant (via SetExplorer or SetTransfer) changes this hash and fences off
// queued sender journals. It is returned only when canTransfer is true.
func (s *Server) placeGeneration(viewer string) string {
	if s.Cat == nil || viewer == "" {
		return ""
	}
	g, err := s.Cat.DeliveryDeviceGrant(viewer)
	if err != nil || g.Proof == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("folio/place-generation/v1\x00" + g.Owner + "\x00" + g.Proof))
	return hex.EncodeToString(sum[:])
}

// queueKey derives a non-reversible session-domain key for sender journals.
// Browser accounts use the per-session delivery proof (not the bearer cookie);
// a node session additionally binds to its node ID. The desktop never receives
// one and uses its local deliveryKey instead.
func queueKey(p principal) string {
	proof := p.grant.Proof
	if proof == "" || p.viewer != "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte("folio/queue-key/v1"))
	mac.Write([]byte(p.owner))
	mac.Write([]byte{0})
	mac.Write([]byte(p.grant.Node))
	mac.Write([]byte{0})
	mac.Write([]byte(proof))
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *Server) places(ctx context.Context, p principal, r libraryRequest) di.LibraryReply {
	if s.Store == nil || s.Cat == nil || p.owner == "" {
		return libraryFailure(401, "登录或设备授权已失效")
	}
	if p.allowed != nil && !p.allowed() {
		return libraryFailure(401, "登录或设备授权已失效")
	}
	if r.Op != "places" && r.Op != "pin" && r.Op != "inbox" {
		return libraryFailure(400, "不支持的操作")
	}
	if r.Device != "" && !deviceValidID(r.Device) || !di.LibraryPath(r.Path) {
		return libraryFailure(400, "无效的请求参数")
	}
	isAdmin := p.viewer == "" && strings.HasPrefix(p.owner, "account/") && s.Store.DeliverySession(p.owner, p.grant.Node, p.grant.Proof)
	if r.Op != "places" {
		if r.Enabled == nil || r.Device == "" {
			return libraryFailure(400, "请指定设备、目录和操作类型")
		}
		if r.Op == "inbox" {
			// Only an administrator account or the device itself may set an
			// inbox. A paired desktop viewing its own folders has p.viewer set
			// to its own device ID; it can only set its own inbox.
			if !isAdmin && (p.viewer == "" || r.Device != p.viewer) {
				return libraryFailure(403, "仅管理员或设备本人可设置默认收件目录")
			}
		}
		kind := "pin"
		if r.Op == "inbox" {
			kind = "inbox"
		}
		if !*r.Enabled {
			if err := s.Store.RemovePlace(p.owner, kind, r.Device, r.Path); err != nil {
				return libraryError(err)
			}
		} else {
			// Never let a caller pin a device that is not in their Explorer namespace.
			visibleDevice := false
			for _, d := range s.Cat.ExplorerNames(p.viewer, true) {
				if d.ID == r.Device {
					visibleDevice = true
					break
				}
			}
			if !visibleDevice {
				return libraryFailure(404, "该设备不在当前可见范围内")
			}
			binding, err := s.Cat.VerifyPlace(ctx, r.Device, r.Path, r.Op == "inbox")
			if err != nil {
				return placeWriteError(err, r.Op == "inbox")
			}
			if err := s.Store.SavePlace(p.owner, kind, r.Device, r.Path, binding); err != nil {
				if errors.Is(err, identity.ErrPlaceLimit) {
					return libraryFailure(409, identity.ErrPlaceLimit.Error())
				}
				return libraryError(err)
			}
		}
	}

	data, err := s.placeList(p)
	if err != nil {
		return libraryError(err)
	}
	if p.allowed != nil && !p.allowed() {
		return libraryFailure(401, "登录或设备授权已失效")
	}
	return librarySuccess(data)
}

func placeWriteError(err error, inbox bool) di.LibraryReply {
	switch {
	case errors.Is(err, di.ErrDenied):
		if inbox {
			return libraryFailure(403, "默认收件目录必须在线且可写，并且未超出当前设备授权范围")
		}
		return libraryFailure(403, "该位置不在当前设备授权范围内")
	case errors.Is(err, di.ErrChanged):
		return libraryFailure(409, "设备离线或目录状态已变化，请稍后重试")
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return libraryFailure(503, "请求超时，请稍后重试")
	default:
		return libraryFailure(400, "请选择设备上现存的可见目录")
	}
}

// placeList reads only the database and in-memory catalog state. Entries
// belonging to deleted devices or rebound shares are pruned; narrowed
// permissions simply hide an entry without deleting it, and offline devices
// keep their entries so reconnects preserve inboxes and pins.
func (s *Server) placeList(p principal) (placesReply, error) {
	labels := s.Cat.ExplorerNames(p.viewer, true)
	byID := make(map[string]string, len(labels))
	for label, d := range labels {
		byID[d.ID] = label
	}
	self := p.viewer
	if self == "" {
		self = p.grant.Node
	}
	canCopy := p.canCopy != nil && p.canCopy()
	admin := false
	if p.viewer == "" && strings.HasPrefix(p.owner, "account/") && p.grant.Proof != "" {
		admin = s.Store.DeliverySession(p.owner, p.grant.Node, p.grant.Proof)
	}
	out := placesReply{
		Self: self, Admin: admin,
		CanTransfer: canCopy, Inboxes: []placeView{}, Pins: []placeView{},
	}
	if p.viewer != "" {
		// Only a desktop with active send permission gets a generation.
		if canCopy {
			out.Generation = s.placeGeneration(p.viewer)
		}
	} else {
		out.QueueKey = queueKey(p)
	}
	for _, kind := range []string{"inbox", "pin"} {
		refs, err := s.Store.Places(p.owner, kind)
		if err != nil {
			return out, err
		}
		for _, ref := range refs {
			d := s.Cat.Find(ref.Device)
			label := byID[ref.Device]
			if d == nil {
				_ = s.Store.RemovePlaceIfBinding(p.owner, kind, ref.Device, ref.Path, ref.Binding)
				continue
			}
			if label == "" {
				continue
			}
			if ref.Binding == "" || ref.Binding != s.Cat.PlaceBinding(ref.Device) {
				// Root or share layout rebound (e.g. same-named folder on a new
				// disk): never route old inbox/pins to the new binding.
				_ = s.Store.RemovePlaceIfBinding(p.owner, kind, ref.Device, ref.Path, ref.Binding)
				continue
			}
			online, writable, visible := s.Cat.PlaceState(ref.Device, ref.Path)
			if !visible {
				continue
			}
			if kind == "inbox" && online && !writable {
				// An online inbox that is no longer writable (or whose directory
				// is confirmed non-writable / non-directory in memory) must not
				// be offered as a delivery destination. Offline devices keep
				// their inbox; sendList / sendStart re-verifies on delivery.
				_ = s.Store.RemovePlaceIfBinding(p.owner, kind, ref.Device, ref.Path, ref.Binding)
				continue
			}
			info := d.Info()
			pv := placeView{
				Device: ref.Device, Path: ref.Path, Name: info.Name, Label: label,
				Title: pathTitle(ref.Path, info.Name), Online: online, Writable: writable,
			}
			if kind == "inbox" {
				out.Inboxes = append(out.Inboxes, pv)
			} else {
				out.Pins = append(out.Pins, pv)
			}
		}
	}
	return out, nil
}

func pathTitle(rel, deviceName string) string {
	if rel == "" {
		return deviceName
	}
	parts := strings.Split(rel, "/")
	return parts[len(parts)-1]
}
