package deviceindex

import (
	"sort"
	"time"
)

// TransferEvent contains only the published path. The private source and staging
// addresses never go to the receiver. It is safe to poll with sleeping disks.
type TransferEvent struct {
	binding  string
	ID       string    `json:"id"`
	Device   string    `json:"device"`
	Path     string    `json:"path"`
	Name     string    `json:"name"`
	Received bool      `json:"received"`
	At       time.Time `json:"at"`
	Route    string    `json:"route"`
}

func (q *CopyQueue) TransferEvents(owner, self string) []TransferEvent {
	out := []TransferEvent{}
	if owner == "" || q == nil {
		return out
	}
	since := time.Now().Add(-24 * time.Hour)
	q.mu.Lock()
	for _, t := range q.tasks {
		if t.view.State != "done" || t.view.Finished.Before(since) || t.parcel != nil && t.parcel.rec.Hidden {
			continue
		}
		received := self != "" && self == t.toID
		if t.owner != owner && !received {
			continue
		}
		out = append(out, TransferEvent{binding: t.toBinding, ID: t.view.ID, Device: t.toID, Path: t.dstPath, Name: t.view.Name, Received: received, At: t.view.Finished, Route: t.view.Route})
	}
	q.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].At.After(out[j].At) })
	if len(out) > 128 {
		out = out[:128]
	}
	// A deleted or newly restricted directory must not leak its previous child names.
	live := out[:0]
	for _, e := range out {
		if h, ok := q.c.IndexEntry(e.Device, e.Path); ok && h.deliveryBinding() == e.binding {
			live = append(live, e)
		}
	}
	return live
}

// DeliveryAuthorized checks the original login and the current generation of
// a device's grant. Temporary messages use the same revocation boundary.
func (q *CopyQueue) DeliveryAuthorized(g DeliveryGrant) bool {
	o, err := q.deliveryBox()
	return err == nil && o.authorized(g)
}
