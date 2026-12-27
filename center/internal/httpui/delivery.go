package httpui

import (
	"context"

	di "isletdrive.local/core/pkg/deviceindex"
)

// Unlike the copy picker, an offline receiver may be selected from its last
// permission-filtered snapshot. No file contents are returned by this route.
func (s *Server) sendList(ctx context.Context, p principal, r libraryRequest) di.LibraryReply {
	c := s.Cat
	byID := map[string]string{}
	for label, d := range c.ExplorerNames(p.viewer, true) {
		byID[d.ID] = label
	}
	writable, online := false, false
	canSend := p.canCopy()
	destinationTag, generation := "", ""
	if r.Device != "" {
		if byID[r.Device] == "" {
			return libraryError(di.ErrPath)
		}
		hit, ok := s.locate(ctx, r.Device, r.Path)
		if !ok || !hit.Entry.Dir {
			return libraryError(di.ErrPath)
		}
		if r.Offset == 0 && hit.Online {
			hit.Device.Browse(ctx, r.Path, "")
			hit, ok = c.IndexEntry(r.Device, r.Path)
			if !ok || !hit.Entry.Dir {
				return libraryError(di.ErrPath)
			}
		}
		writable = di.DeliveryWritable(hit)
		online = hit.Online
		if canSend && writable {
			destinationTag = hit.DestinationTag()
			generation = s.placeGeneration(p.viewer)
		}
	}
	results, err := c.SearchIndex(di.IndexQuery{List: true, Folders: true, Device: r.Device, Path: r.Path, Offset: int(r.Offset), Limit: libraryPage})
	if err != nil {
		return libraryError(err)
	}
	items := make([]libraryRow, 0, len(results.Items))
	for _, h := range results.Items {
		d, e := h.Device, h.Entry
		if d == nil || byID[d.ID] == "" || !e.Dir {
			continue
		}
		items = append(items, libraryRow{reference: reference{d.ID, e.Path}, Name: d.Name, Label: byID[d.ID], Dir: true, Online: h.Online, Last: h.Last, Writable: di.DeliveryWritable(h)})
	}
	return librarySuccess(map[string]any{"canTransfer": canSend && p.canCopy(), "device": r.Device, "path": r.Path, "items": items,
		"destinationTag": destinationTag, "generation": generation, "total": results.Total, "writable": writable, "online": online, "partial": results.Partial})
}

func (s *Server) sendFile(ctx context.Context, p principal, r libraryRequest) di.LibraryReply {
	if !p.canCopy() {
		return libraryFailure(403, "请在管理中心为本机开启客户端浏览和跨设备复制授权")
	}
	g := p.grant
	if p.viewer != "" {
		var err error
		g, err = s.Cat.DeliveryDeviceGrant(p.viewer)
		if err != nil {
			return libraryError(err)
		}
	}
	if err := ctx.Err(); err != nil {
		return libraryError(err)
	}
	if g.Node != "" {
		var err error
		g, err = s.Cat.DeliveryNodeGrant(g)
		if err != nil {
			return libraryError(err)
		}
	}
	if r.Generation != "" && (p.viewer == "" || len(r.Generation) != 64 || s.placeGeneration(p.viewer) != r.Generation) {
		return libraryFailure(403, "设备的投递权限已变化，请重新选择文件")
	}
	if g.Owner != p.owner || !p.canCopy() {
		return libraryError(di.ErrDenied)
	}
	var receipt di.DeliveryReceipt
	var err error
	switch r.Op {
	case "sendStart", "sendRefs":
		if r.To == "" || r.Op == "sendStart" && (len(r.Files) == 0 || len(r.Items) != 0) || r.Op == "sendRefs" && len(r.Items) != 1 {
			return libraryError(di.ErrDeliveryInvalid)
		}
		req := di.DeliveryRequest{DestinationTag: r.DestinationTag, To: r.To, Target: r.Target, Nonce: r.Nonce, Files: r.Files}
		if r.Op == "sendRefs" {
			item := r.Items[0]
			if !deviceValidID(item.Device) || !di.LibraryPath(item.Path) || item.Path == "" {
				return libraryError(di.ErrPath)
			}
			s.locate(ctx, item.Device, item.Path)
			req.Items = []di.CopyItem{{Device: item.Device, Path: item.Path}}
		}
		receipt, err = s.copies.StartDelivery(g, req)
		if err == nil && r.Op == "sendStart" && (p.viewer != "" || g.Node != "") && s.copies.CanDirect(g, receipt.ID) {
			receipt.Direct = true
		}
	case "lanOffer":
		if p.viewer == "" && g.Node == "" {
			return libraryError(di.ErrDenied)
		}
		offer, e := s.copies.DirectOffer(ctx, g, r.ID)
		if e != nil {
			return libraryError(e)
		}
		return librarySuccess(offer)
	case "lanSeal":
		if p.viewer == "" && g.Node == "" {
			return libraryError(di.ErrDenied)
		}
		receipt, err = s.copies.DirectSeal(ctx, g, r.ID, r.Nonce, r.Q)
	case "sendChunk":
		if r.Verify {
			receipt, err = s.copies.VerifyDeliveryChunk(g, r.ID, r.Offset, r.Length)
		} else {
			receipt, err = s.copies.AppendDelivery(g, r.ID, r.Offset, r.Body)
		}
	case "sendSeal":
		receipt, err = s.copies.SealDelivery(g, r.ID)
	case "sendAbort":
		if err = s.copies.AbortDelivery(g, r.ID); err != nil {
			return libraryError(err)
		}
		return librarySuccess(map[string]bool{"ok": true})
	default:
		return libraryError(di.ErrDeliveryInvalid)
	}
	if err != nil {
		return libraryError(err)
	}
	return librarySuccess(receipt)
}
