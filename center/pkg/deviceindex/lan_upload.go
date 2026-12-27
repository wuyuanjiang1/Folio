package deviceindex

import (
	"context"
	"encoding/hex"
	"path"
	"strings"
	"time"
)

// Uploads which have not yet been acknowledged retain an empty encrypted
// relay reservation. If the direct link goes away, the client can replay the
// original request and send from offset zero. A sealed parcel is never replayed.
type lanIntake struct {
	peer      *lanPeer
	stage, id string
	timer     *time.Timer
}

func (q *CopyQueue) releaseIntakeLocked(p *deliveryParcel, keep bool) {
	a := p.intake
	if a == nil {
		return
	}
	p.intake = nil
	if a.timer != nil {
		a.timer.Stop()
	}
	if !keep {
		p.rec.Stage = ""
	}
	dest := p.rec.To
	go func() {
		a.peer.stop(a.id)
		if !keep {
			q.cleanStage(dest, a.stage)
		}
	}()
}

func (q *CopyQueue) CanDirect(g DeliveryGrant, id string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || q.out == nil {
		return false
	}
	p := q.out.parcels[id]
	if p == nil || p.rec.Ready || p.rec.Grant != g || p.rec.View.Total <= 0 || p.blob == nil || p.saved.Load() != 0 || p.rec.To == g.Node || g.Owner == "device/"+p.rec.To {
		return false
	}
	return q.c.Find(p.rec.To).peer() != nil
}

func (q *CopyQueue) DirectOffer(ctx context.Context, g DeliveryGrant, id string) (any, error) {
	if !q.DeliveryAuthorized(g) || !q.CanDirect(g, id) {
		return nil, ErrDenied
	}
	q.mu.Lock()
	p := q.out.parcels[id]
	if p == nil || p.blob == nil || p.rec.Grant != g || p.rec.Ready || q.closed || p.saved.Load() != 0 || !time.Now().Before(p.rec.Expires) {
		q.mu.Unlock()
		return nil, ErrDeliveryClosed
	}
	r, layout := p.rec, p.blob.layout
	dst := q.c.Find(r.To)
	peer := dst.peer()
	if peer == nil || dst == nil || deliveryBinding(dst) != r.ToBinding || !copyDeviceWritable(dst, r.Target) {
		q.mu.Unlock()
		return nil, ErrDenied
	}
	q.releaseIntakeLocked(p, false)
	a := &lanIntake{peer: peer, stage: temp(path.Join(r.Target, path.Base(r.Entry.Path))), id: key()}
	p.intake = a
	q.mu.Unlock()

	success := false
	defer func() {
		if !success {
			q.mu.Lock()
			if p.intake == a {
				q.releaseIntakeLocked(p, false)
			}
			q.mu.Unlock()
			q.cleanStage(dst.ID, a.stage)
		}
	}()
	dr, err := dst.root()
	if err != nil {
		return nil, err
	}
	defer dr.Close()
	if dst.checkLive(dr) != nil || ctx.Err() != nil || absent(dr, path.Join(r.Target, path.Base(r.Entry.Path))) != nil {
		return nil, ErrDeliveryInvalid
	}
	// Arm the listener before creating anything on the destination disk.
	// The sender cannot connect until we return the offer after staging.
	files := make([]lanFile, 0, len(layout.jobs))
	for _, j := range layout.jobs {
		files = append(files, lanFile{Rel: j.rel, Size: j.entry.Size})
	}
	if !q.DeliveryAuthorized(g) || dst.peer() != peer {
		return nil, ErrDenied
	}
	armed, err := peer.call(ctx, lanCommand{Op: "arm", ID: a.id, Path: a.stage, Files: files}, nil)
	if err != nil || armed.Offer == nil || armed.Offer.ID != a.id || armed.Offer.Size != layout.total {
		return nil, ErrDeliveryClosed
	}
	if ctx.Err() != nil || dst.peer() != peer || !q.DeliveryAuthorized(g) || deliveryBinding(dst) != r.ToBinding {
		return nil, ErrDeliveryClosed
	}
	if err = q.ensureStage(dst, dr, a.stage); err != nil {
		return nil, err
	}
	q.mu.Lock()
	if q.closed || p.intake != a || p.rec.Ready || p.saved.Load() != 0 {
		q.mu.Unlock()
		return nil, ErrDeliveryClosed
	}
	p.rec.Stage = a.stage
	err = q.out.disk.save(p.rec)
	q.mu.Unlock()
	if err != nil {
		return nil, ErrDeliveryStorage
	}
	for _, d := range layout.dirs {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err := mkdirStageParents(dr, a.stage, d); err != nil {
			return nil, err
		}
	}
	if !q.DeliveryAuthorized(g) || dst.peer() != peer || deliveryBinding(dst) != r.ToBinding {
		return nil, ErrDenied
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || p.intake != a || p.rec.Ready || p.saved.Load() != 0 || ctx.Err() != nil {
		return nil, ErrDeliveryClosed
	}
	a.timer = time.AfterFunc(time.Until(r.Expires), func() {
		q.mu.Lock()
		defer q.mu.Unlock()
		if p.intake == a {
			q.releaseIntakeLocked(p, false)
		}
	})
	success = true
	return armed.Offer, nil
}

// Seal only after the destination independently confirms the complete byte
// stream, all per-file digests and successful close of every staged writer.
// Publishing still goes through the normal atomic no-overwrite path.
func (q *CopyQueue) DirectSeal(ctx context.Context, g DeliveryGrant, id, ticket, digest string) (DeliveryReceipt, error) {
	var empty DeliveryReceipt
	if !lanHex(digest, 64) || !lanHex(ticket, 32) || !q.DeliveryAuthorized(g) {
		return empty, ErrDenied
	}
	q.mu.Lock()
	p := q.out.parcels[id]
	if q.closed || p == nil || p.rec.Grant != g || p.rec.Revoked || !time.Now().Before(p.rec.Expires) {
		q.mu.Unlock()
		return empty, ErrDeliveryClosed
	}
	if p.rec.Ready {
		res := p.receipt()
		q.mu.Unlock()
		return res, nil
	}
	a := p.intake
	if a == nil || a.id != ticket || p.blob == nil {
		q.mu.Unlock()
		return empty, ErrDeliveryClosed
	}
	layout := p.blob.layout
	q.mu.Unlock()
	result, err := a.peer.call(ctx, lanCommand{Op: "result", Path: a.id}, nil)
	if err != nil || result.Sum != digest || len(result.Hashes) != len(layout.jobs) {
		return empty, ErrDeliveryInvalid
	}
	for _, sum := range result.Hashes {
		if !lanHex(sum, 64) {
			return empty, ErrDeliveryInvalid
		}
	}
	if !q.DeliveryAuthorized(g) {
		return empty, ErrDenied
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || p.intake != a || p.rec.Ready || p.rec.Revoked || p.saved.Load() != 0 || p.rec.Stage != a.stage || !time.Now().Before(p.rec.Expires) {
		return empty, ErrDeliveryClosed
	}
	r := p.rec
	dst := q.c.Find(r.To)
	if dst == nil || deliveryBinding(dst) != r.ToBinding || !copyDeviceWritable(dst, r.Target) {
		return empty, ErrDenied
	}
	r.LANHashes = result.Hashes
	r.Ready = true
	r.View.Route = "lan"
	r.View.Message = "已直传至设备，等待校验"
	r.View.Bytes = layout.total
	r.Expires = time.Now().UTC().Add(deliveryLifetime)
	if q.out.disk.save(r) != nil {
		return empty, ErrDeliveryStorage
	}
	p.rec = r
	p.saved.Store(layout.total)
	q.releaseIntakeLocked(p, true)
	q.admitDeliveryLocked(p)
	return p.receipt(), nil
}

func (r deliveryRecord) recordedStage() bool {
	return permittedInternal(r.Stage) && path.Dir(r.Stage) == path.Dir(path.Join(r.Target, path.Base(r.Entry.Path))) && strings.HasPrefix(path.Base(r.Stage), ".cloudreve-part-") && parcelKey(strings.TrimPrefix(path.Base(r.Stage), ".cloudreve-part-"))
}
func (r deliveryRecord) validDirect(layout *deliveryLayout) bool {
	if !r.Ready || !r.recordedStage() || layout == nil || layout.total == 0 || len(r.LANHashes) != len(layout.jobs) {
		return false
	}
	for _, h := range r.LANHashes {
		if !lanHex(h, 64) {
			return false
		}
	}
	return true
}
func (t *copyTask) keepSealedStage() bool {
	return t.sealedLAN && !copyTerminal(t.view.State) && !t.permRevoked
}

func (t *copyTask) adoptDirect() {
	r := t.parcel.rec
	if t.parcel.blob == nil || !r.validDirect(t.parcel.blob.layout) {
		return
	}
	l := t.parcel.blob.layout
	t.sealedLAN = true
	t.planned = true
	t.stage = r.Stage
	t.totalBytes = l.total
	t.dirs = l.dirs
	t.plan = append([]copyFileJob(nil), l.jobs...)
	for i, h := range r.LANHashes {
		j := &t.plan[i]
		b, _ := hex.DecodeString(h)
		copy(j.hash[:], b)
		j.done = true
		j.direct = true
		j.offset = j.entry.Size
	}
}
