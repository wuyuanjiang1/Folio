package deviceindex

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"time"
)

// If a LAN peer cannot confirm a local hash, the caller falls back to a
// normal verified read. A successful hash mismatch always aborts publication.
func localProof(ctx context.Context, peer *lanPeer, name string, size int64) (sum [32]byte, ok bool) {
	if peer == nil {
		return
	}
	r, err := peer.call(ctx, lanCommand{Op: "hash", Path: name, Files: []lanFile{{Size: size}}}, nil)
	if err != nil || !lanHex(r.Sum, 64) {
		return
	}
	b, _ := hex.DecodeString(r.Sum)
	copy(sum[:], b)
	return sum, true
}

// This optimization is unavailable to legacy clients and external SFTP
// devices. A failed handshake never replaces the ordinary copy path.
func (q *CopyQueue) peerJob(ctx context.Context, t *copyTask, gen uint64, src *Device, job *copyFileJob, dr *storage) (bool, error) {
	if t.upload() != nil || job.offset != 0 || job.entry.Size == 0 || t.lanSkip || t.toID == t.devID {
		return false, nil
	}
	from := src.peer()
	target := q.c.Find(t.toID).peer()
	if from == nil || target == nil {
		return false, nil
	}
	if _, err := dr.Lstat(stagedFilePath(t.stage, t.dir, job.rel)); !os.IsNotExist(err) {
		return false, nil
	}
	if !q.taskAllowed(t) || !q.stillRunning(t, gen) {
		return false, ErrPermissionExpired
	}
	armed, err := target.call(ctx, lanCommand{Op: "arm", Path: t.stage, Files: []lanFile{{Rel: job.rel, Size: job.entry.Size}}}, nil)
	if err != nil || armed.Offer == nil || armed.Offer.Size != job.entry.Size {
		t.lanSkip = true
		return false, nil
	}
	defer target.stop(armed.Offer.ID)
	direct, abort := context.WithCancel(ctx)
	defer abort()
	start := time.Now()
	var last time.Time
	base, done := sumJobsProgress(t.plan)
	progress := func(n int64) {
		if time.Since(last) > time.Second {
			if !q.stillRunning(t, gen) || !q.taskAllowed(t) {
				abort()
				return
			}
			last = time.Now()
		}
		if n <= job.entry.Size {
			q.updateProgress(t, gen, base+n, t.totalBytes, done, len(t.plan), int64(float64(n)/max(.01, time.Since(start).Seconds())))
		}
	}
	sent, err := from.call(direct, lanCommand{Op: "read", Path: sourceFilePath(t, job), Files: []lanFile{{Size: job.entry.Size}}, Offer: armed.Offer}, progress)
	if ctx.Err() != nil || !q.stillRunning(t, gen) {
		return false, errCopyStopped
	}
	if !q.taskAllowed(t) {
		return false, ErrPermissionExpired
	}
	if err != nil {
		t.lanSkip = true
		q.setState(t, gen, "running", "直连不可用，已切换为中心转发")
		return false, nil
	}
	received, err := target.call(ctx, lanCommand{Op: "result", Path: armed.Offer.ID}, nil)
	if err != nil {
		t.lanSkip = true
		return false, nil
	}
	if !lanHex(sent.Sum, sha256.Size*2) || received.Sum != sent.Sum || len(received.Hashes) != 1 || received.Hashes[0] != sent.Sum {
		return false, ErrConflict
	}
	raw, _ := hex.DecodeString(sent.Sum)
	copy(job.hash[:], raw)
	job.offset = job.entry.Size
	job.done = true
	job.direct = true
	q.mu.Lock()
	if t.gen == gen {
		t.view.Route = "lan"
		t.view.Message = "正在通过局域网直传"
	}
	q.mu.Unlock()
	q.updateProgress(t, gen, base+job.offset, t.totalBytes, done+1, len(t.plan), 0)
	return true, nil
}
