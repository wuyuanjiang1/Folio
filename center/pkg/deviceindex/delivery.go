package deviceindex

import (
	"encoding/json"
	"os"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// A receipt is durable before it is acknowledged. A local upload has two
// phases: filling a private blob, then sealing it into a normal copy task.
// References queue a live catalog source without exposing paths to the client.
type DeliveryReceipt struct {
	Direct bool   `json:"direct,omitempty"`
	ID     string `json:"id"`
	Offset int64  `json:"offset"`
	Sealed bool   `json:"sealed"`
	Digest string `json:"digest,omitempty"`
}

type DeliveryRequest struct {
	Nonce, To, Target string
	DestinationTag    string `json:",omitempty"`
	Files             []DeliveryFile
	Items             []CopyItem
}

type deliveryRecord struct {
	LANHashes                          []string `json:",omitempty"`
	ID, Nonce, Owner, Stage            string
	Grant                              DeliveryGrant
	To, Target, ToBinding              string
	From, FromBinding                  string
	Entry                              Entry
	Files                              []DeliveryFile
	RequestHash                        string
	Ready, Hidden, Committing, Revoked bool
	Expires                            time.Time
	View                               CopyTask
}

type deliveryParcel struct {
	intake *lanIntake
	// q.mu guards rec, and serializes seal, abort and reclamation. Only one
	// append at a time holds ioMu. No append ever reacquires q.mu with it held.
	rec    deliveryRecord
	ioMu   sync.Mutex
	saved  atomic.Int64
	blob   *deliveryBlob
	source *Device
}

type deliveryOutbox struct {
	disk    *deliveryDisk
	hub     *Hub
	session func(owner, node, proof string) bool
	parcels map[string]*deliveryParcel
}

func (p *deliveryParcel) receipt() DeliveryReceipt {
	return DeliveryReceipt{ID: p.rec.ID, Offset: p.saved.Load(), Sealed: p.rec.Ready}
}
func (t *copyTask) upload() *deliveryBlob {
	if t.parcel == nil {
		return nil
	}
	return t.parcel.blob
}

func (q *CopyQueue) deliveryBox() (*deliveryOutbox, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || q.out == nil {
		return nil, ErrDeliveryStorage
	}
	return q.out, nil
}

// Reserve the unreceived portion of active uploads as well as a free-space
// floor. Limits are applied to hidden pre-seal requests too.
func (q *CopyQueue) reserveLocked(owner string, size int64, upload bool) error {
	total, active, all := 0, 0, len(q.tasks)
	for _, t := range q.tasks {
		if t.owner == owner {
			total++
			if !copyTerminal(t.view.State) {
				active++
			}
		}
	}
	pending := size
	for _, p := range q.out.parcels {
		if p.rec.Ready {
			continue
		}
		all++
		if p.rec.Owner == owner {
			total++
			active++
		}
		pending += p.rec.View.Total - p.saved.Load()
	}
	if all >= copyMaxGlobalTotal || len(q.out.parcels) >= copyMaxGlobalTotal*2 || active >= copyMaxOwnerActive || total >= copyMaxOwnerTotal {
		return ErrDeliverySpace
	}
	if upload {
		stats, err := diskStats(q.out.disk.dir)
		if err != nil || stats.Frsize == 0 {
			return ErrDeliveryStorage
		}
		if stats.Bavail*stats.Frsize < uint64(pending+pending/100+512<<20) {
			return ErrDeliverySpace
		}
	}
	return nil
}

func (o *deliveryOutbox) replay(g DeliveryGrant, nonce, hash string) (DeliveryReceipt, bool, error) {
	for _, p := range o.parcels {
		r := p.rec
		if r.Owner != g.Owner || r.Nonce != nonce {
			continue
		}
		if r.Grant != g || r.Revoked || !time.Now().Before(r.Expires) {
			return DeliveryReceipt{}, true, ErrDeliveryClosed
		}
		if r.RequestHash != hash {
			return DeliveryReceipt{}, true, ErrDeliveryInvalid
		}
		return p.receipt(), true, nil
	}
	return DeliveryReceipt{}, false, nil
}

func (q *CopyQueue) StartDelivery(g DeliveryGrant, req DeliveryRequest) (DeliveryReceipt, error) {
	var empty DeliveryReceipt
	o, err := q.deliveryBox()
	if err != nil {
		return empty, err
	}
	upload := len(req.Files) > 0
	if !parcelKey(req.Nonce) || !validCopyTarget(req.Target) || (upload && len(req.Items) != 0) || (!upload && len(req.Items) != 1) {
		return empty, ErrDeliveryInvalid
	}
	if !o.authorized(g) {
		return empty, ErrDenied
	}
	data, err := json.Marshal(req)
	if err != nil || len(data) > deliveryMaxNote/2 {
		return empty, ErrDeliveryInvalid
	}
	hash := chunkDigest(data)
	q.mu.Lock()
	receipt, found, err := o.replay(g, req.Nonce, hash)
	q.mu.Unlock()
	if found {
		return receipt, err
	}

	target, ok := q.c.IndexEntry(req.To, req.Target)
	if !ok || !DeliveryWritable(target) {
		return empty, ErrDenied
	}
	// The local journal can outlive a disk change on a paired device.
	// An empty hint keeps older clients compatible, but grants no access.
	if req.DestinationTag != "" && req.DestinationTag != target.DestinationTag() {
		return empty, ErrShareChanged
	}
	now := time.Now().UTC()
	r := deliveryRecord{ID: key(), Nonce: req.Nonce, Owner: g.Owner, Grant: g, RequestHash: hash,
		To: req.To, Target: req.Target, ToBinding: target.deliveryBinding(), Expires: now.Add(deliveryIdle)}
	r.View = CopyTask{ID: r.ID, Created: now, Delivery: true, State: "queued", Message: "已排队，等待投递"}
	p := &deliveryParcel{}
	if upload {
		layout, err := layoutDelivery(req.Files, now)
		if err != nil {
			return empty, err
		}
		r.Files = append([]DeliveryFile(nil), req.Files...)
		r.Entry = layout.root
		r.View.Total = layout.total
		r.View.Files = len(layout.jobs)
		r.View.Source = "本机文件"
		r.View.Message = "已暂存到中心，等待投递"
		p.blob = &deliveryBlob{disk: o.disk, id: r.ID, layout: layout}
	} else {
		src := req.Items[0]
		if !valid(src.Path) || protectedContainer(src.Path) {
			return empty, ErrPath
		}
		hit, ok := q.c.IndexEntry(src.Device, src.Path)
		if !ok || !copySourceAllowedByScope(hit.Device, src.Path, hit.Entry.Dir) {
			return empty, ErrDenied
		}
		r.Entry = hit.Entry
		r.From = src.Device
		r.FromBinding = hit.deliveryBinding()
		r.View.Total = r.Entry.Size
		r.View.Source = hit.Device.Name + " / " + src.Path
		r.Ready = true
		r.Expires = now.Add(deliveryLifetime)
	}
	r.View.Name = path.Base(r.Entry.Path)
	dst := path.Join(req.Target, r.View.Name)
	if !valid(dst) || protectedContainer(dst) {
		return empty, ErrPath
	}
	if r.From == r.To && strings.HasPrefix(strings.ToLower(dst)+"/", strings.ToLower(r.Entry.Path)+"/") {
		return empty, ErrPath
	}
	r.View.Target = target.Device.Name + " / " + dst
	p.rec = r
	if !o.authorized(g) {
		return empty, ErrPermissionExpired
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return empty, ErrDeliveryClosed
	}
	if receipt, found, err := o.replay(g, req.Nonce, hash); found {
		return receipt, err
	}
	if err = q.reserveLocked(g.Owner, r.View.Total, upload); err != nil {
		return empty, err
	}
	if upload {
		f, err := o.disk.root.OpenFile(r.ID+".bin", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return empty, ErrDeliveryStorage
		}
		if err = f.Close(); err != nil {
			_ = o.disk.root.Remove(r.ID + ".bin")
			return empty, ErrDeliveryStorage
		}
	}
	if o.disk.save(r) != nil {
		if upload {
			_ = o.disk.root.Remove(r.ID + ".bin")
		}
		return empty, ErrDeliveryStorage
	}
	o.parcels[r.ID] = p
	if r.Ready {
		q.admitDeliveryLocked(p)
	}
	return p.receipt(), nil
}

// Append acknowledges only bytes already synced to the private spool.
// A duplicate write is accepted only if the entire old chunk matches.
func (q *CopyQueue) AppendDelivery(g DeliveryGrant, id string, offset int64, body []byte) (DeliveryReceipt, error) {
	return q.deliveryChunk(g, id, offset, body, 0)
}

// VerifyDeliveryChunk revalidates a resumed upload against its authenticated
// spool without retransmitting the prefix or advancing the committed offset.
func (q *CopyQueue) VerifyDeliveryChunk(g DeliveryGrant, id string, offset int64, length int) (DeliveryReceipt, error) {
	if offset < 0 || length <= 0 || length > deliveryChunk {
		return DeliveryReceipt{}, ErrDeliveryInvalid
	}
	return q.deliveryChunk(g, id, offset, nil, length)
}

func (q *CopyQueue) deliveryChunk(g DeliveryGrant, id string, offset int64, body []byte, checkLength int) (DeliveryReceipt, error) {
	var empty DeliveryReceipt
	o, err := q.deliveryBox()
	if err != nil {
		return empty, err
	}
	if !o.authorized(g) {
		return empty, ErrDenied
	}
	q.mu.Lock()
	p := o.parcels[id]
	if q.closed || p == nil || g != p.rec.Grant || p.rec.Ready || !time.Now().Before(p.rec.Expires) || p.blob == nil {
		q.mu.Unlock()
		return empty, ErrDeliveryClosed
	}
	if checkLength == 0 {
		q.releaseIntakeLocked(p, false)
	}
	p.ioMu.Lock()
	q.mu.Unlock()
	defer p.ioMu.Unlock()
	if checkLength > 0 {
		digest, e := p.blob.pieceDigest(offset, checkLength)
		if e != nil {
			return empty, e
		}
		return DeliveryReceipt{ID: id, Offset: p.blob.written, Digest: digest}, nil
	}
	if err = p.blob.append(offset, body); err != nil {
		return empty, err
	}
	p.saved.Store(p.blob.written)
	return DeliveryReceipt{ID: id, Offset: p.blob.written, Digest: chunkDigest(body)}, nil
}

func (q *CopyQueue) SealDelivery(g DeliveryGrant, id string) (DeliveryReceipt, error) {
	var empty DeliveryReceipt
	o, err := q.deliveryBox()
	if err != nil {
		return empty, err
	}
	if !o.authorized(g) {
		return empty, ErrDenied
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	p := o.parcels[id]
	if q.closed || p == nil || g != p.rec.Grant || !time.Now().Before(p.rec.Expires) || p.rec.Revoked {
		return empty, ErrDeliveryClosed
	}
	if p.rec.Ready {
		return p.receipt(), nil
	}
	p.ioMu.Lock()
	defer p.ioMu.Unlock()
	if p.blob == nil || p.blob.written != p.blob.layout.total {
		return empty, ErrDeliveryInvalid
	}
	r := p.rec
	r.Expires = time.Now().UTC().Add(deliveryLifetime)
	r.Ready = true
	if o.disk.save(r) != nil {
		return empty, ErrDeliveryStorage
	}
	p.rec = r
	q.admitDeliveryLocked(p)
	return p.receipt(), nil
}

func (q *CopyQueue) AbortDelivery(g DeliveryGrant, id string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || q.out == nil {
		return ErrDeliveryStorage
	}
	p := q.out.parcels[id]
	if p == nil || p.rec.Grant != g {
		return nil
	}
	if p.rec.Ready {
		// The upload no longer exists. Only task control cancels a sealed job.
		return nil
	}
	q.clearParcelLocked(p)
	return nil
}

func (q *CopyQueue) admitDeliveryLocked(p *deliveryParcel) {
	r := p.rec
	o := q.out
	q.seq++
	dst := path.Join(r.Target, path.Base(r.Entry.Path))
	t := &copyTask{owner: r.Owner, view: r.View, seq: q.seq, parcel: p, srcPath: r.Entry.Path, devID: r.From, dir: r.Entry.Dir, entry: r.Entry,
		toBinding: r.ToBinding, fromBinding: r.FromBinding, toID: r.To, dstPath: dst, stage: temp(dst), permRevoked: r.Revoked}
	if p.blob != nil {
		t.devID = "parcel-" + r.ID
		p.source = &Device{Source: Source{ID: t.devID, Name: "本机文件"}, data: &snapshot{}, online: true}
	}
	t.adoptDirect()
	grant, expiry := r.Grant, r.Expires
	t.allowed = func() bool { return time.Now().Before(expiry) && o.authorized(grant) }
	q.tasks[r.ID] = t
	q.cond.Broadcast()
}

func (q *CopyQueue) deliveryBound(t *copyTask, src, dest *Device) bool {
	return dest != nil && t.toBinding == deliveryBinding(dest) &&
		(t.upload() != nil || src != nil && t.fromBinding == deliveryBinding(src))
}
