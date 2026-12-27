package httpui

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"sort"
	"strings"
	"time"

	"isletdrive.local/core/internal/identity"
	di "isletdrive.local/core/pkg/deviceindex"
)

const libraryPage = 60

type reference struct {
	Device string `json:"device"`
	Path   string `json:"path"`
}

type libraryRequest struct {
	DestinationTag string            `json:"destinationTag"`
	Generation     string            `json:"generation"`
	Nonce          string            `json:"nonce"`
	Files          []di.DeliveryFile `json:"files"`
	Body           []byte            `json:"body"`
	Op             string            `json:"op"`
	Revision       string            `json:"revision"`
	Q              string            `json:"q"`
	Type           string            `json:"type"`
	Device         string            `json:"device"`
	Label          string            `json:"label"`
	Path           string            `json:"path"`
	Offset         int64             `json:"offset"`
	Length         int               `json:"length"`
	Verify         bool              `json:"verify"`
	Folders        bool              `json:"folders"`
	Enabled        *bool             `json:"enabled"`
	Modified       time.Time         `json:"modified"`
	Size           int64             `json:"size"`
	Items          []reference       `json:"items"`
	To             string            `json:"to"`
	Target         string            `json:"target"`
	ID             string            `json:"id"`
	Action         string            `json:"action"`
}

// A browser and a Linux console use the same account's library. A desktop
// has a paired device identity, never an implied administrator account.
type principal struct {
	grant            di.DeliveryGrant
	owner, viewer    string
	allowed, canCopy func() bool
}

type libraryRow struct {
	reference
	Name     string     `json:"name"`
	Label    string     `json:"label"`
	Dir      bool       `json:"dir"`
	Size     int64      `json:"size"`
	Modified time.Time  `json:"modified"`
	Online   bool       `json:"online"`
	Last     time.Time  `json:"last,omitzero"`
	Writable bool       `json:"writable"`
	Starred  bool       `json:"starred"`
	Visited  *time.Time `json:"visited,omitempty"`
}
type libraryPageData struct {
	FolderWritable bool         `json:"folderWritable"`
	Revision       string       `json:"revision,omitempty"`
	Items          []libraryRow `json:"items"`
	Devices        []libraryRow `json:"devices"`
	Total          int          `json:"total"`
	Scanning       bool         `json:"scanning"`
	Partial        bool         `json:"partial"`
	CanTransfer    bool         `json:"canTransfer"`
}

func accountOwner(id int64) string { return fmt.Sprintf("account/%d", id) }

func (s *Server) libraryRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/library", s.admin(func(w http.ResponseWriter, r *http.Request) {
		if s.Cat == nil {
			fail(w, 503, "设备目录不可用")
			return
		}
		var raw json.RawMessage
		if !decode(w, r, &raw, di.LibraryRequestLimit) {
			return
		}
		id, token := current(r).ID, sessionToken(r)
		permitted := func() bool {
			u, err := s.Store.Resolve(token)
			return err == nil && !u.Disabled && u.Admin && u.ID == id
		}
		res := s.handleLibrary(r.Context(), principal{owner: accountOwner(id), allowed: permitted, canCopy: permitted, grant: di.DeliveryGrant{Owner: accountOwner(id), Proof: identity.DeliveryProof("", token)}}, raw)
		if res.Status != 200 {
			fail(w, res.Status, res.Error)
			return
		}
		ok(w, res.Data)
	}))
	mux.HandleFunc("POST /api/explorer-transfer", s.admin(func(w http.ResponseWriter, r *http.Request) {
		var in deviceExplorerInput
		if !decode(w, r, &in, 4096) {
			return
		}
		if in.ID == nil || !deviceValidID(*in.ID) || in.Enabled == nil {
			fail(w, 400, "请选择设备并指定复制权限")
			return
		}
		if s.Cat == nil {
			fail(w, 503, "设备目录不可用")
			return
		}
		if err := s.Cat.SetTransfer(*in.ID, *in.Enabled); err != nil {
			if errors.Is(err, di.ErrDenied) {
				fail(w, 403, "请先开启该设备的客户端浏览授权")
				return
			}
			deviceWriteError(w, err, "未能保存复制权限")
			return
		}
		ok(w, struct{}{})
	}))
}

func (s *Server) pairedLibrary(ctx context.Context, peer di.LibraryPeer, session string, raw json.RawMessage) di.LibraryReply {
	if !peer.Allowed() {
		return libraryFailure(403, "设备授权已经失效")
	}
	if !peer.Node {
		return s.handleLibrary(ctx, principal{owner: "device/" + peer.ID, viewer: peer.ID, allowed: peer.Allowed, canCopy: peer.CanCopy}, raw)
	}
	u, err := s.Store.ResolveNode(peer.ID, session)
	if err != nil || !u.Admin || u.Disabled || u.ID == 0 {
		return libraryFailure(401, "登录已失效，请重新登录")
	}
	allowed := func() bool {
		if !peer.Allowed() {
			return false
		}
		current, err := s.Store.ResolveNode(peer.ID, session)
		return err == nil && current.ID == u.ID && current.Admin && !current.Disabled
	}
	return s.handleLibrary(ctx, principal{owner: accountOwner(u.ID), allowed: allowed, canCopy: allowed, grant: di.DeliveryGrant{Owner: accountOwner(u.ID), Node: peer.ID, Proof: identity.DeliveryProof(peer.ID, session)}}, raw)
}

func libraryFailure(status int, msg string) di.LibraryReply {
	return di.LibraryReply{Status: status, Error: msg}
}
func librarySuccess(data any) di.LibraryReply {
	b, err := json.Marshal(data)
	if err != nil || len(b) > (4<<20)-1024 {
		return libraryFailure(500, "结果过大，请缩小查找范围")
	}
	return di.LibraryReply{Status: 200, Data: b}
}
func libraryError(err error) di.LibraryReply {
	switch {
	case errors.Is(err, di.ErrDeliveryInvalid):
		return libraryFailure(400, di.ErrDeliveryInvalid.Error())
	case errors.Is(err, di.ErrDeliverySpace):
		return libraryFailure(507, di.ErrDeliverySpace.Error())
	case errors.Is(err, di.ErrShareChanged):
		return libraryFailure(409, di.ErrShareChanged.Error())
	case errors.Is(err, di.ErrDeliveryClosed):
		return libraryFailure(410, di.ErrDeliveryClosed.Error())
	case errors.Is(err, di.ErrDeliveryStorage):
		return libraryFailure(503, di.ErrDeliveryStorage.Error())
	case errors.Is(err, di.ErrDenied):
		return libraryFailure(403, "没有访问该位置的权限")
	case errors.Is(err, di.ErrBusy):
		return libraryFailure(409, di.ErrBusy.Error())
	case errors.Is(err, di.ErrExists):
		return libraryFailure(409, di.ErrExists.Error())
	case errors.Is(err, identity.ErrFavoriteLimit):
		return libraryFailure(409, identity.ErrFavoriteLimit.Error())
	case errors.Is(err, di.ErrChanged), errors.Is(err, di.ErrConflict):
		return libraryFailure(409, "设备离线或文件已变化，请刷新后重试")
	case errors.Is(err, di.ErrPath):
		return libraryFailure(400, "该位置或任务已不可用，请刷新后重试")
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return libraryFailure(503, "请求超时，请稍后重试")
	}
	return libraryFailure(503, "暂时无法完成操作，请刷新后重试")
}

func (s *Server) starSet(owner string) (map[reference]bool, error) {
	stars, err := s.Store.Locations(owner, true)
	if err != nil {
		return nil, err
	}
	set := make(map[reference]bool, len(stars))
	for _, star := range stars {
		set[reference{star.Device, star.Path}] = true
	}
	return set, nil
}

func (s *Server) handleLibrary(ctx context.Context, p principal, raw json.RawMessage) di.LibraryReply {
	var req libraryRequest
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if len(raw) > di.LibraryRequestLimit || decoder.Decode(&req) != nil || decoder.Decode(new(any)) != io.EOF || req.Offset < 0 ||
		req.Op != "read" && req.Op != "sendChunk" && (req.Offset > 1<<30 || req.Verify) ||
		req.Op == "sendChunk" && req.Verify && req.Body != nil ||
		(req.Op != "sendStart" && req.Op != "sendChunk" && req.Op != "clipPut" && len(raw) > 256<<10) ||
		(req.Op != "sendChunk" && req.Op != "clipPut" && req.Body != nil) || (req.Op != "sendStart" && req.Files != nil) || len(req.Q) > 512 || len(req.Items) > 100 || !di.LibraryPath(req.Path) || !di.LibraryPath(req.Target) ||
		req.Device != "" && !deviceValidID(req.Device) || req.To != "" && !deviceValidID(req.To) {
		return libraryFailure(400, "无效的请求参数")
	}
	if !p.allowed() {
		return libraryFailure(401, "登录或设备授权已失效")
	}
	answer := s.runLibrary(ctx, p, req)
	if answer.Status == 200 && !p.allowed() {
		return libraryFailure(401, "登录或设备授权已失效")
	}
	return answer
}

// A desktop directory can be ahead of a bounded remote scan. Consult the
// live parent once, then use the same permission-filtered index as search.
func (s *Server) locate(ctx context.Context, id, rel string) (di.IndexHit, bool) {
	if hit, ok := s.Cat.IndexEntry(id, rel); ok {
		return hit, true
	}
	if d := s.Cat.Find(id); d != nil && d.Info().Online && rel != "" && di.LibraryPath(rel) {
		parent := path.Dir(rel)
		if parent == "." {
			parent = ""
		}
		d.Browse(ctx, parent, "")
		return s.Cat.IndexEntry(id, rel)
	}
	return di.IndexHit{}, false
}

func (s *Server) runLibrary(ctx context.Context, p principal, r libraryRequest) di.LibraryReply {
	c := s.Cat
	success := func(err error) di.LibraryReply {
		if err != nil {
			return libraryError(err)
		}
		return librarySuccess(map[string]bool{"ok": true})
	}
	switch r.Op {
	case "places", "pin", "inbox":
		return s.places(ctx, p, r)
	case "events":
		self := p.viewer
		if self == "" {
			self = p.grant.Node
		}
		return librarySuccess(map[string]any{"events": s.copies.TransferEvents(p.owner, self)})
	case "clipList", "clipPut", "clipGet", "clipDrop":
		return s.clipboard(p, r)
	case "sendList":
		return s.sendList(ctx, p, r)
	case "sendStart", "sendChunk", "sendSeal", "sendAbort", "sendRefs", "lanOffer", "lanSeal":
		return s.sendFile(ctx, p, r)
	case "read":
		// Native workers only read through their existing read-only viewer.
		if p.viewer != "" {
			return libraryError(di.ErrDenied)
		}
		d := c.Find(r.Device)
		if d == nil {
			return libraryError(di.ErrPath)
		}
		chunk, err := d.LibraryChunk(ctx, r.Path, r.Size, r.Modified, r.Offset, r.Length)
		if err != nil {
			return libraryError(err)
		}
		// Verification is an authenticated reread, not a cached checksum.
		// This works on HTTP origins where WebCrypto is unavailable, and
		// keeps the extra bytes off the browser and node connections.
		result := map[string]any{"size": r.Size, "digest": fmt.Sprintf("%x", sha256.Sum256(chunk))}
		if !r.Verify {
			result["body"] = chunk
		}
		return librarySuccess(result)
	case "tasks":
		tasks := s.copies.Tasks(p.owner)
		if tasks == nil {
			tasks = []di.CopyTask{}
		}
		return librarySuccess(map[string]any{"tasks": tasks})
	case "control":
		if !p.canCopy() && r.Action != "cancel" && r.Action != "dismiss" {
			return libraryError(di.ErrDenied)
		}
		err := s.copies.Control(p.owner, r.ID, r.Action)
		if errors.Is(err, di.ErrPermissionExpired) {
			return libraryFailure(403, "原任务的登录或授权已失效，请重新发起复制")
		}
		return success(err)
	case "copy":
		if !p.canCopy() {
			return libraryFailure(403, "请在中心的设备管理中单独开启客户端跨设备复制授权")
		}
		if len(r.Items) == 0 || r.To == "" {
			return libraryError(di.ErrPath)
		}
		dest, ok := s.locate(ctx, r.To, r.Target)
		if !ok || !dest.Entry.Dir || !dest.Online || !dest.Writable {
			return libraryFailure(403, "请选择在线且可写的目标目录")
		}
		batch := make([]di.CopyItem, 0, len(r.Items))
		unique := make(map[reference]bool)
		for _, ref := range r.Items {
			if ref.Path == "" || !di.LibraryPath(ref.Path) || !deviceValidID(ref.Device) || unique[ref] {
				return libraryError(di.ErrPath)
			}
			unique[ref] = true
			hit, ok := s.locate(ctx, ref.Device, ref.Path)
			if !ok || !hit.Online {
				return libraryError(di.ErrChanged)
			}
			e := hit.Entry
			batch = append(batch, di.CopyItem{Device: ref.Device, Path: ref.Path, Dir: e.Dir, Size: e.Size, Modified: e.Modified})
		}
		tasks, err := s.copies.Submit(p.owner, batch, r.To, r.Target, p.canCopy)
		if err != nil {
			return libraryError(err)
		}
		return librarySuccess(map[string]any{"tasks": tasks})
	case "clearRecent":
		return success(s.Store.ClearVisits(p.owner))
	case "index":
		return success(c.RequestIndex(r.Device))
	}
	labels := c.ExplorerNames(p.viewer, true)
	byID := make(map[string]string, len(labels))
	for label, d := range labels {
		byID[d.ID] = label
	}
	if r.Label != "" {
		d := labels[r.Label]
		if d == nil || r.Device != "" && r.Device != d.ID {
			return libraryError(di.ErrPath)
		}
		r.Device = d.ID
	}
	if r.Device != "" && byID[r.Device] == "" {
		return libraryError(di.ErrPath)
	}
	if r.Op == "visit" || r.Op == "star" {
		if r.Op == "star" && r.Enabled == nil {
			return libraryError(di.ErrPath)
		}
		if r.Op == "star" && !*r.Enabled {
			return success(s.Store.RemoveStar(p.owner, r.Device, r.Path))
		}
		_, ok := s.locate(ctx, r.Device, r.Path)
		if !ok {
			return libraryError(di.ErrPath)
		}
		return success(s.Store.SaveLocation(p.owner, r.Device, r.Path, r.Op == "star"))
	}
	stars, err := s.starSet(p.owner)
	if err != nil {
		return libraryError(err)
	}
	if r.Op == "stars" {
		if r.Device == "" {
			return libraryError(di.ErrPath)
		}
		paths := make([]string, 0)
		for ref := range stars {
			if ref.Device != r.Device || !di.LibraryPath(ref.Path) {
				continue
			}
			if _, ok := c.IndexEntry(ref.Device, ref.Path); ok {
				paths = append(paths, ref.Path)
			}
		}
		sort.Strings(paths)
		return librarySuccess(map[string]any{"paths": paths, "device": r.Device, "canTransfer": p.canCopy()})
	}
	row := func(h di.IndexHit) libraryRow {
		d, e := h.Device, h.Entry
		ref := reference{d.ID, e.Path}
		return libraryRow{reference: ref, Name: d.Name, Label: byID[d.ID], Dir: e.Dir, Size: e.Size, Modified: e.Modified,
			Online: h.Online, Last: h.Last, Writable: h.Writable && h.Online, Starred: stars[ref]}
	}
	if r.Op == "resolve" || r.Op == "describe" {
		h, ok := s.locate(ctx, r.Device, r.Path)
		if !ok {
			return libraryError(di.ErrPath)
		}
		return librarySuccess(map[string]any{"item": row(h), "canTransfer": p.canCopy()})
	}
	data := libraryPageData{Items: []libraryRow{}, Devices: []libraryRow{}, CanTransfer: p.canCopy()}
	for _, d := range c.All() {
		if head, ok := c.IndexEntry(d.ID, ""); ok && byID[d.ID] != "" {
			data.Devices = append(data.Devices, row(head))
			info := d.Info()
			data.Scanning = data.Scanning || info.Scanning
			data.Partial = data.Partial || info.Partial
		}
	}
	offset := int(r.Offset)
	add := func(e libraryRow) {
		if data.Total >= offset && len(data.Items) < libraryPage {
			data.Items = append(data.Items, e)
		}
		data.Total++
	}
	switch r.Op {
	case "recent", "saved":
		locations, err := s.Store.Locations(p.owner, r.Op == "saved")
		if err != nil {
			return libraryError(err)
		}
		for _, v := range locations {
			if byID[v.Device] == "" || !di.LibraryPath(v.Path) || r.Device != "" && v.Device != r.Device {
				continue
			}
			if h, ok := c.IndexEntry(v.Device, v.Path); ok {
				e := row(h)
				if r.Op == "recent" {
					e.Visited = &v.Touched
				}
				add(e)
			}
		}
	case "search", "list", "children":
		q := strings.TrimSpace(r.Q)
		allRoots := r.Op == "list" && r.Device == "" || r.Op == "search" && q == "" && (r.Type == "" || r.Type == "all") && r.Device == ""
		if r.Op == "children" {
			d := c.Find(r.Device)
			if d == nil {
				return libraryError(di.ErrPath)
			}
			if p.viewer != "" {
				return libraryError(di.ErrDenied)
			}
			files, total, revision, err := d.LibraryFolder(ctx, r.Path, offset, libraryPage, r.Revision)
			if err != nil {
				return libraryError(err)
			}
			data.Revision = revision
			data.Total = total
			info := d.Info()
			for _, file := range files {
				data.Items = append(data.Items, row(di.IndexHit{Device: d, Entry: file, Online: true, Last: info.Last}))
			}
			break
		}
		if allRoots {
			for _, e := range data.Devices {
				add(e)
			}
			break
		}
		if r.Op == "list" && r.Offset == 0 && r.Device != "" {
			if d := c.Find(r.Device); d != nil && d.Info().Online {
				d.Browse(ctx, r.Path, "")
			}
		}
		if r.Op == "list" && r.Device != "" {
			if dir, ok := c.IndexEntry(r.Device, r.Path); ok {
				data.FolderWritable = dir.Online && di.DeliveryWritable(dir)
			}
		}
		query := di.IndexQuery{Q: q, Type: r.Type, Device: r.Device, Path: r.Path, Offset: offset, Limit: libraryPage, List: r.Op != "search", Folders: r.Folders}
		results, err := c.SearchIndex(query)
		if err != nil {
			return libraryError(err)
		}
		data.Total = results.Total
		data.Scanning = data.Scanning || results.Scanning
		data.Partial = results.Partial
		for _, h := range results.Items {
			if h.Device != nil && byID[h.Device.ID] != "" && di.LibraryPath(h.Entry.Path) {
				data.Items = append(data.Items, row(h))
			}
		}
	default:
		return libraryFailure(400, "不支持的操作")
	}
	return librarySuccess(data)
}
