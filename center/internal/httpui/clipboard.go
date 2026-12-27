package httpui

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	di "isletdrive.local/core/pkg/deviceindex"
)

const clipLifetime = 15 * time.Minute
const clipBudget = 32 << 20

// Clips never go to the filesystem, the search index or the transfer history.
// Browser targets are ephemeral aliases for one exact administrator session.
// A device can read only clips addressed to its current grant generation.
type clipBoard struct {
	mu       sync.Mutex
	targets  map[string]clipAddress
	messages map[string]*clipMessage
	timer    *time.Timer
}
type clipAddress struct {
	grant di.DeliveryGrant
	name  string
	until time.Time
}
type clipTarget struct {
	Device string `json:"device"`
	Name   string `json:"name"`
	Online bool   `json:"online"`
}
type clipHeader struct {
	ID      string    `json:"id"`
	Type    string    `json:"type"`
	Size    int       `json:"size"`
	Name    string    `json:"name"`
	Created time.Time `json:"created"`
	Expires time.Time `json:"expires"`
}
type clipMessage struct {
	head     clipHeader
	from, to di.DeliveryGrant
	body     []byte
}

func (b *clipBoard) remove(id string) {
	if m := b.messages[id]; m != nil {
		clear(m.body)
		delete(b.messages, id)
	}
}

func (b *clipBoard) sweep(now time.Time) {
	for id, m := range b.messages {
		if !now.Before(m.head.Expires) {
			b.remove(id)
		}
	}
	for k, t := range b.targets {
		if !now.Before(t.until) {
			delete(b.targets, k)
		}
	}
}
func (b *clipBoard) schedule() {
	if b.timer != nil {
		return
	}
	var first time.Time
	consider := func(t time.Time) {
		if first.IsZero() || t.Before(first) {
			first = t
		}
	}
	for _, m := range b.messages {
		consider(m.head.Expires)
	}
	for _, a := range b.targets {
		consider(a.until)
	}
	if !first.IsZero() {
		b.timer = time.AfterFunc(time.Until(first), func() {
			b.mu.Lock()
			defer b.mu.Unlock()
			b.timer = nil
			b.sweep(time.Now())
			b.schedule()
		})
	}
}
func clipAlias(g di.DeliveryGrant) string {
	if id, ok := strings.CutPrefix(g.Owner, "device/"); ok {
		return id
	}
	d := sha256.Sum256([]byte("folio/clipboard/v1\x00" + g.Owner + "\x00" + g.Node + "\x00" + g.Proof))
	return "@" + hex.EncodeToString(d[:16])
}
func clipBodyOK(typ string, body []byte) bool {
	if len(body) == 0 || len(body) > 700<<10 {
		return false
	}
	if typ == "text" {
		return len(body) <= 64<<10 && utf8.Valid(body) && bytes.IndexByte(body, 0) == -1
	}
	if typ != "image/png" && typ != "image/jpeg" {
		return false
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(body))
	return err == nil && "image/"+format == typ && cfg.Width > 0 && cfg.Height > 0 && cfg.Width <= 8192 && cfg.Height <= 8192 && int64(cfg.Width)*int64(cfg.Height) <= 16<<20
}

func (s *Server) clipboard(p principal, r libraryRequest) di.LibraryReply {
	if !p.canCopy() {
		return libraryFailure(403, "请先在中心为本机开启跨设备复制")
	}
	if r.Op == "clipPut" && !clipBodyOK(r.Type, r.Body) {
		return libraryFailure(400, "仅支持 64 KiB 内的文本或 700 KiB 内的 PNG、JPEG 图片")
	}
	grant := p.grant
	var err error
	if p.viewer != "" {
		grant, err = s.Cat.DeliveryDeviceGrant(p.viewer)
	} else if grant.Node != "" {
		grant, err = s.Cat.DeliveryNodeGrant(grant)
	}
	valid := s.copies.DeliveryAuthorized
	if err != nil || grant.Owner != p.owner || !valid(grant) {
		return libraryError(di.ErrDenied)
	}
	self := clipAlias(grant)
	name := "管理中心网页"
	if id := p.viewer + p.grant.Node; id != "" {
		d := s.Cat.Find(id)
		if d == nil {
			return libraryError(di.ErrDenied)
		}
		name = d.Name
		if grant.Node != "" {
			name += " 控制台"
		}
	}
	b := &s.clips
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now().UTC()
	if b.targets == nil {
		b.targets = make(map[string]clipAddress)
		b.messages = make(map[string]*clipMessage)
	}
	b.sweep(now)
	defer b.schedule()
	switch r.Op {
	case "clipList":
		targets := []clipTarget{}
		for _, d := range s.Cat.All() {
			info := s.Cat.DeviceInfo(d)
			if info.Transfer && info.ID != self && !strings.HasPrefix(info.ID, "@") {
				targets = append(targets, clipTarget{info.ID, info.Name, info.Online})
			}
		}
		if p.viewer == "" {
			if _, ok := b.targets[self]; ok || len(b.targets) < 64 {
				b.targets[self] = clipAddress{grant, name, now.Add(clipLifetime)}
			}
		}
		for id, a := range b.targets {
			if id == self {
				continue
			}
			if !valid(a.grant) {
				delete(b.targets, id)
				continue
			}
			targets = append(targets, clipTarget{id, a.name + " · " + id[1:7], true})
		}
		sort.Slice(targets, func(i, j int) bool { return targets[i].Name < targets[j].Name })
		items := []clipHeader{}
		for id, m := range b.messages {
			if m.to != grant {
				continue
			}
			if !valid(m.from) {
				b.remove(id)
				continue
			}
			items = append(items, m.head)
		}
		sort.Slice(items, func(i, j int) bool { return items[i].Created.After(items[j].Created) })
		return librarySuccess(map[string]any{"self": self, "targets": targets, "items": items})
	case "clipPut":
		if r.To == "" || r.To == self {
			return libraryFailure(400, "请先选择另一台设备")
		}
		var dest di.DeliveryGrant
		if strings.HasPrefix(r.To, "@") {
			dest = b.targets[r.To].grant
		} else {
			dest, err = s.Cat.DeliveryDeviceGrant(r.To)
		}
		if err != nil || dest.Owner == "" || !valid(dest) || !p.canCopy() || !valid(grant) {
			return libraryFailure(403, "接收端授权已失效，请刷新目标设备")
		}
		count, used := 0, 0
		for _, m := range b.messages {
			used += len(m.body)
			if m.to == dest {
				count++
			}
		}
		if count >= 20 || len(b.messages) >= 512 || used+len(r.Body) > clipBudget {
			return libraryFailure(429, "剪贴板暂存已满，请清理后重试")
		}
		var id [16]byte
		rand.Read(id[:])
		h := clipHeader{hex.EncodeToString(id[:]), r.Type, len(r.Body), name, now, now.Add(clipLifetime)}
		b.messages[h.ID] = &clipMessage{h, grant, dest, bytes.Clone(r.Body)}
	case "clipGet", "clipDrop":
		m := b.messages[r.ID]
		if m == nil || m.to != grant {
			return libraryFailure(404, "内容已过期或不存在")
		}
		if r.Op == "clipGet" {
			if !valid(m.from) {
				b.remove(r.ID)
				return libraryFailure(404, "内容已失效")
			}
			return librarySuccess(map[string]any{"type": m.head.Type, "body": m.body})
		}
		b.remove(r.ID)
	default:
		return libraryFailure(400, "无效的剪贴板请求")
	}
	return librarySuccess(map[string]bool{"ok": true})
}
