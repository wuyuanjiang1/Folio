package deviceindex

import (
	"errors"
	"os"
	"path"
	"strings"
	"time"
)

// An unstarted task only has a proposed path. Never open a connection to
// delete it, adopt an existing directory, or delete by a wildcard match.
type copyStage struct{ device, path string }
type stageRecord struct {
	binding string
	dest    *Device
	pending bool
	after   time.Time
}

func (q *CopyQueue) ensureStage(d *Device, r *storage, name string) error {
	if d == nil || !permittedInternal(name) || !strings.HasPrefix(path.Base(name), ".cloudreve-part-") || len(path.Base(name)) != 48 {
		return ErrDenied
	}
	binding := deliveryBinding(d)
	k := copyStage{d.ID, name}
	q.mu.Lock()
	old := q.stages[k]
	full := len(q.stages) >= copyMaxGlobalTotal
	usable := old != nil && old.dest == d && old.binding == binding && !old.pending
	q.mu.Unlock()
	if old != nil && !usable {
		return ErrDenied
	}
	if old == nil && full {
		return ErrBusy
	}
	if err := r.Mkdir(name, 0700); err != nil {
		if !os.IsExist(err) {
			return err
		}
		if !usable {
			return ErrExists
		}
		st, err := inspect(r, name)
		if err != nil {
			return err
		}
		if !st.IsDir() {
			return ErrDenied
		}
		return nil
	}
	q.mu.Lock()
	q.stages[k] = &stageRecord{dest: d, binding: binding}
	q.mu.Unlock()
	return nil
}
func (q *CopyQueue) forgetStage(k copyStage) {
	q.mu.Lock()
	delete(q.stages, k)
	q.mu.Unlock()
}

// Network cleanup is owned by one worker and remains independent of the
// visible task list. Cancelling, signing out and dismissing tasks never dial
// an unavailable server on the calling goroutine.
func (q *CopyQueue) cleanStage(toID, stage string) {
	k := copyStage{toID, stage}
	q.mu.Lock()
	rec := q.stages[k]
	if rec == nil || rec.pending {
		q.mu.Unlock()
		return
	}
	rec.pending = true
	rec.after = time.Now()
	if rec.dest.remote == nil {
		// Preserve the local cancellation guarantee. Only network-backed
		// targets need a separate cleanup worker.
		rec.after = rec.after.Add(time.Minute)
		q.mu.Unlock()
		q.removeStages(rec.dest, []copyStage{k})
		return
	}
	q.mu.Unlock()
	select {
	case q.cleanWake <- struct{}{}:
	default:
	}
}

func (q *CopyQueue) cleanupLoop() {
	defer close(q.cleanDone)
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-q.cleanStop:
			q.sweepStages(true)
			return
		case <-ticker.C:
		case <-q.cleanWake:
		}
		q.sweepStages(false)
	}
}
func (q *CopyQueue) sweepStages(final bool) {
	now := time.Now()
	groups := map[*Device][]copyStage{}
	q.mu.Lock()
	for k, r := range q.stages {
		if !r.pending || now.Before(r.after) {
			continue
		}
		r.after = now.Add(time.Minute)
		groups[r.dest] = append(groups[r.dest], k)
	}
	q.mu.Unlock()
	for d, keys := range groups {
		if final && d.remote != nil && !d.Info().Online {
			continue
		}
		q.removeStages(d, keys)
	}
}
func (q *CopyQueue) removeStages(d *Device, keys []copyStage) {
	if q.c.Find(d.ID) != d {
		// A replacement device can have a different root behind the same ID.
		for _, k := range keys {
			q.forgetStage(k)
		}
		return
	}
	if err := q.runTestHook("cleanup-stage", d.ID, keys[0].path, 0); err != nil {
		return
	}
	r, err := d.root()
	if err != nil {
		return
	}
	defer r.Close()
	for _, k := range keys {
		if q.c.Find(d.ID) != d {
			break
		}
		q.mu.Lock()
		rec := q.stages[k]
		ok := rec != nil && rec.dest == d && rec.pending
		q.mu.Unlock()
		if !ok {
			continue
		}
		if rec.binding != deliveryBinding(d) {
			// Never remove a look-alike private path on a replacement volume.
			q.forgetStage(k)
			continue
		}
		err = r.RemoveAll(k.path)
		if err == nil || errors.Is(err, os.ErrNotExist) {
			q.forgetStage(k)
		}
	}
}
