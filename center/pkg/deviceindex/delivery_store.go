package deviceindex

import (
	"sort"
	"strings"
	"time"
)

// EnableDeliveries is called once while installing the server's handlers.
// A failure disables new deliveries but leaves ordinary copies functional.
func (q *CopyQueue) EnableDeliveries(session func(owner, node, proof string) bool) error {
	if q.c == nil {
		return ErrDeliveryStorage
	}
	disk, err := openDeliveryDisk(q.c.hub)
	if err != nil {
		return ErrDeliveryStorage
	}
	o := &deliveryOutbox{disk: disk, hub: q.c.hub, session: session, parcels: map[string]*deliveryParcel{}}
	// Only a successfully authenticated journal may name an old private stage.
	// Capture expired and revoked records before restore discards those jobs.
	recovered := make(map[copyStage]string)
	if err = o.restore(func(r deliveryRecord) {
		if r.recordedStage() {
			recovered[copyStage{r.To, r.Stage}] = r.ToBinding
		}
	}); err != nil {
		disk.root.Close()
		return ErrDeliveryStorage
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || q.out != nil {
		disk.root.Close()
		return ErrDeliveryClosed
	}
	q.out = o
	ready := make([]*deliveryParcel, 0, len(o.parcels))
	for _, p := range o.parcels {
		if !p.rec.Ready {
			p.rec.Stage = ""
		}
		if p.rec.Ready && !p.rec.Hidden {
			ready = append(ready, p)
		}
	}
	sort.Slice(ready, func(i, j int) bool { return ready[i].rec.View.Created.Before(ready[j].rec.View.Created) })
	for _, p := range ready {
		q.admitDeliveryLocked(p)
	}
	// A sealed direct upload has no relay copy. Keep that exact stage alive
	// until the resumed worker verifies it or a user cancels the task.
	for k, binding := range recovered {
		dest := q.c.Find(k.device)
		if dest != nil && (deliveryBinding(dest) == binding || !dest.indexView().online) {
			q.stages[k] = &stageRecord{dest: dest, binding: binding, pending: true}
		}
	}
	for _, t := range q.tasks {
		if s := q.stages[copyStage{t.toID, t.stage}]; s != nil && t.keepSealedStage() {
			s.pending = false
		}
	}
	for _, s := range q.stages {
		if s.pending {
			select {
			case q.cleanWake <- struct{}{}:
			default:
			}
			break
		}
	}
	return nil
}

func (o *deliveryOutbox) restore(remember func(deliveryRecord)) error {
	dir, err := o.disk.root.Open(".")
	if err != nil {
		return err
	}
	names, err := dir.Readdirnames(-1)
	dir.Close()
	if err != nil {
		return err
	}
	now := time.Now()
	hasJob := map[string]bool{}
	for _, name := range names {
		id, ok := strings.CutSuffix(name, ".job")
		if !ok || !parcelKey(id) {
			continue
		}
		hasJob[id] = true
		r, err := o.disk.load(id)
		// If a different key was configured, do not destroy the original data.
		if err != nil || r.Grant.Owner != r.Owner || !r.View.Delivery {
			continue
		}
		remember(r)
		if !now.Before(r.Expires) || (!r.Ready && !o.authorized(r.Grant)) {
			o.erase(id)
			continue
		}
		p := &deliveryParcel{rec: r}
		retryable := !r.Hidden && !r.Revoked && r.View.State != "canceled" && r.View.State != "done"
		if retryable && !o.authorized(r.Grant) {
			p.rec.View.State = "canceled"
			p.rec.View.Message = "原登录或授权已失效，投递已终止"
			p.rec.Revoked = true
			retryable = false
		}
		if retryable && r.From == "" {
			layout, e := layoutDelivery(r.Files, r.View.Created)
			if e == nil {
				p.blob = &deliveryBlob{disk: o.disk, id: id, layout: layout}
				if len(r.LANHashes) > 0 {
					if !r.validDirect(layout) {
						e = ErrDeliveryInvalid
					} else {
						p.blob.written = layout.total
					}
				} else {
					e = p.blob.recover(r.Ready)
				}
			}
			if e != nil || layout.root != r.Entry {
				if !r.Ready {
					o.erase(id)
					continue
				}
				p.rec.View.State = "failed"
				p.rec.View.Message = "暂存文件不完整，请重新发送"
				p.rec.Revoked = true
				retryable = false
			} else {
				p.saved.Store(p.blob.written)
			}
		}
		if !retryable {
			p.blob = nil
			p.rec.Files = nil
			_ = o.disk.root.Remove(id + ".bin")
		}
		if r.Ready {
			v := &p.rec.View
			v.Speed = 0
			if retryable && r.Committing {
				// Power loss between rename and journal acknowledgement is ambiguous.
				// Never redeliver automatically or claim it was received.
				v.State = "failed"
				v.Message = "投递确认中断，请先检查接收目录再重试"
				p.rec.Committing = false
			}
			if !copyTerminal(v.State) {
				v.Bytes = 0
				if len(p.rec.LANHashes) > 0 {
					v.Bytes = v.Total
				}
				v.Completed = 0
				if v.State != "paused" {
					v.State = "queued"
					v.Message = "已从中心恢复，等待投递"
				} else {
					v.Message = "已暂停，可继续投递"
				}
			}
			if !retryable || r.Committing {
				_ = o.disk.save(p.rec)
			}
		}
		o.parcels[id] = p
	}
	for _, name := range names {
		if id, ok := strings.CutSuffix(name, ".tmp"); ok && parcelKey(id) {
			_ = o.disk.root.Remove(name)
		}
		if id, ok := strings.CutSuffix(name, ".bin"); ok && parcelKey(id) && !hasJob[id] {
			_ = o.disk.root.Remove(name)
		}
	}
	return nil
}
func (o *deliveryOutbox) erase(id string) {
	_ = o.disk.root.Remove(id + ".bin")
	_ = o.disk.root.Remove(id + ".job")
	delete(o.parcels, id)
}
func (q *CopyQueue) clearParcelLocked(p *deliveryParcel) {
	p.ioMu.Lock()
	defer p.ioMu.Unlock()
	q.releaseIntakeLocked(p, false)
	q.out.erase(p.rec.ID)
}

// The journal records control decisions, not every progress update. Recovery
// restarts delivery from the sealed payload, never an untrusted partial file.
func (q *CopyQueue) persistDeliveryLocked(t *copyTask, committing bool) error {
	if t.parcel == nil {
		return nil
	}
	p := t.parcel
	r := &p.rec
	r.View = t.view
	r.Revoked = t.permRevoked
	r.Committing = committing
	if t.view.State == "done" {
		r.Stage = ""
	}
	release := r.Hidden || r.Revoked || t.view.State == "done" || t.view.State == "canceled"
	if release {
		t.releasePlanLocked()
		r.Files = nil
		r.LANHashes = nil
	}
	err := q.out.disk.save(*r)
	if release {
		_ = q.out.disk.root.Remove(r.ID + ".bin")
		if err != nil && (t.view.State == "canceled" || r.Revoked || r.Hidden) {
			_ = q.out.disk.root.Remove(r.ID + ".job")
		}
	}
	if err != nil {
		return ErrDeliveryStorage
	}
	return nil
}

func (q *CopyQueue) recordStage(t *copyTask, gen uint64, stage string) error {
	if t.parcel == nil {
		return nil
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || t.gen != gen || q.tasks[t.view.ID] != t {
		return errCopyStopped
	}
	if t.parcel.rec.Stage == stage {
		return nil
	}
	t.parcel.rec.Stage = stage
	return q.persistDeliveryLocked(t, false)
}

// Keep a minimal idempotency receipt after dismissal. Retransmission of the
// final RPC must never accidentally create a second delivery.
func (q *CopyQueue) hideParcelLocked(t *copyTask) error {
	if t.parcel == nil {
		return nil
	}
	t.parcel.rec.Hidden = true
	return q.persistDeliveryLocked(t, false)
}

func (q *CopyQueue) pruneDeliveries(owner string) {
	q.mu.Lock()
	o := q.out
	if q.closed || o == nil {
		q.mu.Unlock()
		return
	}
	type probe struct {
		p       *deliveryParcel
		grant   DeliveryGrant
		expired bool
	}
	var candidates []probe
	for _, p := range o.parcels {
		if owner != "" && p.rec.Owner != owner && (p.rec.Grant.Node == "" || owner != "device/"+p.rec.Grant.Node) {
			continue
		}
		expired := !time.Now().Before(p.rec.Expires)
		if expired || !p.rec.Ready || !p.rec.Hidden && p.rec.View.State == "failed" && !p.rec.Revoked {
			candidates = append(candidates, probe{p, p.rec.Grant, expired})
		}
	}
	q.mu.Unlock()
	for _, c := range candidates {
		if !c.expired && o.authorized(c.grant) {
			continue
		}
		q.mu.Lock()
		p := c.p
		if !q.closed && o.parcels[p.rec.ID] == p {
			t := q.tasks[p.rec.ID]
			switch {
			case t == nil:
				q.clearParcelLocked(p)
			case copyTerminal(t.view.State) && !t.running && c.expired:
				delete(q.tasks, t.view.ID)
				q.clearParcelLocked(p)
			case t.view.State == "failed" && !t.running:
				t.permRevoked = true
				t.view.State = "canceled"
				t.view.Message = "原登录或授权已失效，投递已终止"
				_ = q.persistDeliveryLocked(t, false)
			}
		}
		q.mu.Unlock()
	}
}

func (q *CopyQueue) closeOutbox() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.out == nil {
		return
	}
	for _, p := range q.out.parcels {
		q.releaseIntakeLocked(p, false)
		p.ioMu.Lock()
		p.ioMu.Unlock()
	}
	_ = q.out.disk.root.Close()
}
