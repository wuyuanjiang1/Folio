package deviceindex

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"io"
	"maps"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

// CopyItem selects a source entry on a device. Dir, Size and Modified supplied
// by callers are never trusted: Submit resolves type, size and mtime from the
// device index so a stale client cannot copy the wrong version.
type CopyItem struct {
	Device   string
	Path     string
	Dir      bool
	Size     int64
	Modified time.Time
}

// CopyTask is the wire view matching contract.md's Task object.
type CopyTask struct {
	Delivery  bool      `json:"delivery,omitempty"`
	Route     string    `json:"route,omitempty"`
	Finished  time.Time `json:"finished,omitzero"`
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Source    string    `json:"source"`
	Target    string    `json:"target"`
	State     string    `json:"state"`
	Bytes     int64     `json:"bytes"`
	Total     int64     `json:"total"`
	Speed     int64     `json:"speed"`
	Message   string    `json:"message"`
	Created   time.Time `json:"created"`
	Files     int       `json:"files,omitempty"`
	Completed int       `json:"completed,omitempty"`
}

const (
	copyMaxBatchItems  = 100
	copyMaxOwnerActive = 200
	copyMaxOwnerTotal  = 500
	copyMaxGlobalTotal = 4000
	copyWorkerCount    = 3
	copyChunkSize      = 256 << 10
	copyTailBytes      = 64 << 10
)

var (
	// ErrPermissionExpired means the original submit/resume/retry grant is no
	// longer valid (logged out, session expired, grant revoked, or revoked
	// callback fired). The caller must submit a fresh copy request instead of
	// retrying the stale task. It also matches errors.Is(err, ErrDenied) so
	// existing HTTP handlers map it to 403 automatically.
	ErrPermissionExpired = fmt.Errorf("%w: 原任务的登录或授权已失效，请重新发起复制", ErrDenied)
	errCopyStopped       = errors.New("copy stopped")
	errSourceBroken      = errors.New("copy source connection lost")
	errDestBroken        = errors.New("copy destination connection lost")
)

type copyFileJob struct {
	direct    bool
	rel       string // slash-separated path relative to item ("" for a single file)
	entry     Entry  // verified regular-file metadata from source
	offset    int64  // bytes written to the staged partial file
	done      bool
	hash      [sha256.Size]byte
	hasherSum hash.Hash
}

// copyRunIO tracks handles owned by one worker run so ctx cancellation
// (pause, cancel, Close) closes handles and interrupts blocked I/O promptly.
type copyRunIO struct {
	mu  sync.Mutex
	dr  *storage
	dfw fileWriter
	src *storage
	sf  fileReader
}

func (r *copyRunIO) closeSF() {
	r.mu.Lock()
	f := r.sf
	r.sf = nil
	r.mu.Unlock()
	if f != nil {
		_ = f.Close()
	}
}

func (r *copyRunIO) closeSrc() {
	r.closeSF()
	r.mu.Lock()
	s := r.src
	r.src = nil
	r.mu.Unlock()
	if s != nil {
		_ = s.Close()
	}
}

func (r *copyRunIO) closeDestWriter() {
	r.mu.Lock()
	w := r.dfw
	r.dfw = nil
	r.mu.Unlock()
	if w != nil {
		_ = w.Close()
	}
}

func (r *copyRunIO) closeDest() {
	r.closeDestWriter()
	r.mu.Lock()
	d := r.dr
	r.dr = nil
	r.mu.Unlock()
	if d != nil {
		_ = d.Close()
	}
}

func (r *copyRunIO) closeAll() {
	r.closeDest()
	r.closeSrc()
}

func (r *copyRunIO) setDest(dr *storage) {
	r.mu.Lock()
	old := r.dr
	r.dr = dr
	r.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
}

func (r *copyRunIO) dest() *storage {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.dr
}

func (r *copyRunIO) setSrc(s *storage) {
	r.mu.Lock()
	old := r.src
	r.src = s
	r.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
}

func (r *copyRunIO) source() *storage {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.src
}

func (r *copyRunIO) setSF(f fileReader) {
	r.mu.Lock()
	old := r.sf
	r.sf = f
	r.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
}

func (r *copyRunIO) setWriter(w fileWriter) {
	r.mu.Lock()
	old := r.dfw
	r.dfw = w
	r.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}
}

func (r *copyRunIO) writer() fileWriter {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.dfw
}

type copyTask struct {
	fromBinding, toBinding string
	lanSkip                bool
	sealedLAN              bool
	parcel                 *deliveryParcel
	wake                   *time.Timer
	delay                  time.Duration
	owner                  string
	view                   CopyTask
	seq                    uint64
	devID                  string
	srcPath                string
	dir                    bool
	entry                  Entry
	toID                   string
	dstPath                string
	stage                  string
	allowed                func() bool

	// Fields below are guarded by q.mu.
	gen         uint64
	cancel      context.CancelFunc
	running     bool
	publishing  bool
	published   bool
	keepPartial bool
	resetPlan   bool

	// Plan state is accessed by at most one worker while running==true.
	plan        []copyFileJob
	dirs        []string
	planned     bool
	totalBytes  int64
	permRevoked bool // set by RevokeOwner/grant callback; terminal until recreated
}

type CopyQueue struct {
	out    *deliveryOutbox
	c      *Catalog
	ctx    context.Context
	cancel context.CancelFunc

	mu             sync.Mutex
	cond           *sync.Cond
	tasks          map[string]*copyTask
	closed         bool
	seq            uint64
	wg             sync.WaitGroup
	testHookMu     sync.RWMutex
	testHook       func(event, devID, p string, offset int64) error // test-only hook; nil in normal operation
	unregisterHook func()
	stages         map[copyStage]*stageRecord
	cleanWake      chan struct{}
	cleanStop      chan struct{}
	cleanDone      chan struct{}
}

// RevokeOwner immediately terminates non-terminal tasks belonging to owner
// (owner="" revokes all owners, e.g. when the handler/server is detached).
// Paused/waiting/running tasks are canceled and their staged partial data is
// cleaned, so a stale paused task can never sit forever or resume later under
// a different grant. Terminal records remain visible for audit/dismiss.
func (q *CopyQueue) RevokeOwner(owner string) {
	q.revoke(owner, nil)
}

// RevokeInvalid only retires jobs whose original session no longer resolves.
// Multiple consoles can share an account; signing out of one must not cancel
// a different console's work. Evaluate callbacks outside the queue lock.
func (q *CopyQueue) RevokeInvalid(owner string) {
	q.mu.Lock()
	var candidates []*copyTask
	for _, t := range q.tasks {
		match := owner == "" || owner == t.owner || t.parcel != nil && t.parcel.rec.Grant.Node != "" && owner == "device/"+t.parcel.rec.Grant.Node
		if match && !copyTerminal(t.view.State) {
			candidates = append(candidates, t)
		}
	}
	q.mu.Unlock()
	var stale map[*copyTask]bool
	for _, t := range candidates {
		if !q.taskAllowed(t) {
			if stale == nil {
				stale = make(map[*copyTask]bool)
			}
			stale[t] = true
		}
	}
	if len(stale) > 0 {
		q.revoke("", stale) // candidates are already restricted to this owner or node
	}
	q.pruneDeliveries(owner)
}

func (q *CopyQueue) revoke(owner string, stale map[*copyTask]bool) {
	var stages []struct{ to, stage string }
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	for _, t := range q.tasks {
		if owner != "" && t.owner != owner || stale != nil && !stale[t] {
			continue
		}
		if copyTerminal(t.view.State) {
			continue
		}
		if t.publishing {
			// The final request has gone out. We cannot retract it or report
			// cancellation. Preserve the actual outcome, never retry the write.
			t.permRevoked = true
			t.view.Message = "授权已撤销，正在确认先前发出的写入"
			continue
		}
		t.permRevoked = true
		t.gen++
		t.keepPartial = false
		if t.cancel != nil {
			t.cancel()
			t.cancel = nil
		}
		t.view.State = "canceled"
		t.view.Speed = 0
		t.view.Message = "授权已撤销或会话已失效，任务已终止；如需继续请重新发起复制"
		if t.parcel != nil {
			t.view.Message = "授权已撤销或会话已失效，投递已终止"
		}
		_ = q.persistDeliveryLocked(t, false)
		if !t.running {
			stages = append(stages, struct{ to, stage string }{t.toID, t.stage})
		}
	}
	q.cond.Broadcast()
	q.mu.Unlock()
	for _, s := range stages {
		q.cleanStage(s.to, s.stage)
	}
}

func (q *CopyQueue) runTestHook(event, devID, p string, offset int64) error {
	q.testHookMu.RLock()
	hook := q.testHook
	q.testHookMu.RUnlock()
	if hook == nil {
		return nil
	}
	return hook(event, devID, p, offset)
}

func (q *CopyQueue) setTestHook(hook func(event, devID, p string, offset int64) error) {
	q.testHookMu.Lock()
	q.testHook = hook
	q.testHookMu.Unlock()
}

func NewCopyQueue(c *Catalog) *CopyQueue {
	ctx, cancel := context.WithCancel(context.Background())
	q := &CopyQueue{
		c:      c,
		ctx:    ctx,
		cancel: cancel,
		tasks:  make(map[string]*copyTask),
	}
	q.cond = sync.NewCond(&q.mu)
	q.stages = make(map[copyStage]*stageRecord)
	q.cleanWake = make(chan struct{}, 1)
	q.cleanStop = make(chan struct{})
	q.cleanDone = make(chan struct{})
	go q.cleanupLoop()
	// Paused jobs have no worker checking their token when it expires.
	q.wg.Add(1)
	go func() {
		defer q.wg.Done()
		tick := time.NewTicker(time.Minute)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				q.RevokeInvalid("")
			}
		}
	}()
	for i := 0; i < copyWorkerCount; i++ {
		q.wg.Add(1)
		go q.worker()
	}
	if c != nil {
		q.unregisterHook = c.RegisterLibraryRevokeHook(func(owner string) {
			if owner == "" {
				q.RevokeOwner("")
			} else {
				q.RevokeInvalid(owner)
			}
		})
	}
	return q
}

func copyTerminal(s string) bool {
	return s == "done" || s == "failed" || s == "canceled"
}

func (q *CopyQueue) Tasks(owner string) []CopyTask {
	out := []CopyTask{}
	q.mu.Lock()
	for _, t := range q.tasks {
		if t.owner == owner {
			out = append(out, t.view)
		}
	}
	q.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		if !out[i].Created.Equal(out[j].Created) {
			return out[i].Created.After(out[j].Created)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func validCopyTarget(target string) bool {
	return target == "" || valid(target)
}

// copyDeviceWritable mirrors Device.Info().Writable without requiring a fresh
// scan, plus per-target scope policy checks for scoped agent shares.
func copyDeviceWritable(d *Device, target string) bool {
	if d == nil || !d.Writable || d.readOnlyRoot() {
		return false
	}
	if target == "." {
		target = ""
	}
	v := d.indexView()
	// A task may wait for a previously writable device to reconnect.
	v.online = true
	return !v.retired && LibraryPath(target) && v.writable(Entry{Path: target, Dir: true})
}

func copySourceAllowedByScope(d *Device, p string, dir bool) bool {
	if d == nil {
		return false
	}
	pol := d.scopePolicy()
	return pol.indexAllowedPath(p, dir)
}

func (q *CopyQueue) Submit(owner string, items []CopyItem, to, target string, allowed func() bool) ([]CopyTask, error) {
	if owner == "" {
		return nil, ErrDenied
	}
	if q.c == nil || len(items) == 0 {
		return nil, errors.New("未选择要复制的文件或文件夹")
	}
	if len(items) > copyMaxBatchItems {
		return nil, errors.New("单次复制最多选择 100 个项目")
	}
	if !validCopyTarget(target) {
		return nil, ErrPath
	}
	if allowed == nil || !allowed() {
		return nil, ErrDenied
	}
	dest := q.c.Find(to)
	targetBinding := deliveryBinding(dest)
	if !copyDeviceWritable(dest, target) {
		return nil, ErrDenied
	}
	type resolved struct {
		binding string
		dev     *Device
		entry   Entry
		name    string
		to      string
	}
	res := make([]resolved, 0, len(items))
	seenFold := map[string]bool{}
	for _, it := range items {
		if !valid(it.Path) || protectedContainer(it.Path) {
			return nil, ErrPath
		}
		src := q.c.Find(it.Device)
		if src == nil {
			return nil, ErrChanged
		}
		// Always take type, size and mtime from the catalog index snapshot.
		src.mu.RLock()
		tag := src.idx.scope.Binding
		idx, ok := src.data.paths[it.Path]
		var e Entry
		if ok {
			e = src.data.Entries[idx]
		}
		src.mu.RUnlock()
		if !ok || !valid(e.Path) || protectedContainer(e.Path) || !copySourceAllowedByScope(src, e.Path, e.Dir) {
			return nil, ErrDenied
		}
		name := path.Base(e.Path)
		if !safe(name) {
			return nil, ErrPath
		}
		dst := path.Join(target, name)
		if !valid(dst) || protectedContainer(dst) {
			return nil, ErrDenied
		}
		if src == dest && e.Dir && strings.HasPrefix(strings.ToLower(dst)+"/", strings.ToLower(e.Path)+"/") {
			return nil, ErrPath
		}
		fold := strings.ToLower(dst)
		if seenFold[fold] {
			return nil, ErrExists
		}
		seenFold[fold] = true
		res = append(res, resolved{shareBinding(src, tag), src, e, name, dst})
	}

	// Re-check permission immediately before enqueueing.
	if !allowed() {
		return nil, ErrPermissionExpired
	}
	now := time.Now().UTC()
	views := make([]CopyTask, 0, len(res))

	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return nil, ErrDenied
	}
	activeByOwner := map[string]int{}
	totalByOwner := map[string]int{}
	for _, old := range q.tasks {
		totalByOwner[old.owner]++
		if !copyTerminal(old.view.State) {
			activeByOwner[old.owner]++
		}
	}
	errQuota := errors.New("任务数量已达上限，请先清理已结束的任务")
	if len(q.tasks)+len(res) > copyMaxGlobalTotal || activeByOwner[owner]+len(res) > copyMaxOwnerActive || totalByOwner[owner]+len(res) > copyMaxOwnerTotal {
		return nil, errQuota
	}
	for _, r := range res {
		q.seq++
		t := &copyTask{
			owner:       owner,
			fromBinding: r.binding, toBinding: targetBinding,
			seq:     q.seq,
			devID:   r.dev.ID,
			srcPath: r.entry.Path,
			dir:     r.entry.Dir,
			entry:   r.entry,
			toID:    dest.ID,
			dstPath: r.to,
			stage:   temp(r.to),
			allowed: allowed,
			view: CopyTask{
				ID:      key(),
				Name:    r.name,
				Source:  r.dev.Name + " / " + r.entry.Path,
				Target:  dest.Name + " / " + r.to,
				State:   "queued",
				Total:   r.entry.Size,
				Created: now,
				Message: "等待复制",
			},
		}
		q.tasks[t.view.ID] = t
		views = append(views, t.view)
	}
	q.cond.Broadcast()
	return views, nil
}

func (q *CopyQueue) Control(owner, id, action string) error {
	if owner == "" || !validID.MatchString(id) {
		return ErrDenied
	}
	// allowed() must be invoked without holding q.mu.
	if action == "retry" || action == "resume" {
		q.mu.Lock()
		t := q.tasks[id]
		if t == nil || t.owner != owner {
			q.mu.Unlock()
			return ErrDenied
		}
		if t.permRevoked {
			q.mu.Unlock()
			return ErrPermissionExpired
		}
		okState := action == "resume" && t.view.State == "paused" ||
			action == "retry" && t.view.State == "failed"
		allowedFn := t.allowed
		q.mu.Unlock()
		if !okState {
			return errors.New("任务当前状态不支持此操作")
		}
		if allowedFn == nil || !allowedFn() {
			// Mark the stale task explicitly so future calls never treat a later
			// grant toggle as permission to resume this old session's task.
			q.mu.Lock()
			if cur := q.tasks[id]; cur == t && t.owner == owner {
				t.permRevoked = true
				if action == "resume" && t.view.State == "paused" {
					t.keepPartial = false
					t.view.State = "failed"
					t.view.Speed = 0
					t.view.Message = ErrPermissionExpired.Error()
					t.gen++
					if t.cancel != nil {
						t.cancel()
						t.cancel = nil
					}
				}
			}
			if t.permRevoked {
				_ = q.persistDeliveryLocked(t, false)
			}
			cleanup := !t.running && t.permRevoked
			to, stage := t.toID, t.stage
			q.mu.Unlock()
			if cleanup {
				q.cleanStage(to, stage)
			}
			return ErrPermissionExpired
		}
	}

	cleanOutside := false
	toID, stage := "", ""
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return ErrDenied
	}
	t := q.tasks[id]
	if t == nil || t.owner != owner {
		// Same error as nonexistent IDs: do not leak cross-owner task existence.
		q.mu.Unlock()
		return ErrDenied
	}
	switch action {
	case "pause":
		switch t.view.State {
		case "paused":
			q.mu.Unlock()
			return nil
		case "queued", "waiting", "running", "verifying":
			if t.publishing {
				q.mu.Unlock()
				return errors.New("任务正在发布结果，请稍后再试")
			}
			t.gen++
			t.keepPartial = true
			if t.cancel != nil {
				t.cancel()
				t.cancel = nil
			}
			t.view.State = "paused"
			t.view.Speed = 0
			t.view.Message = "已暂停，继续时保留已传输进度"
		default:
			q.mu.Unlock()
			return errors.New("任务当前状态无法暂停")
		}
	case "resume":
		if t.view.State != "paused" {
			q.mu.Unlock()
			return errors.New("只有已暂停的任务可以继续")
		}
		t.view.State = "queued"
		t.view.Speed = 0
		t.view.Message = "已继续排队"
		q.cond.Broadcast()
	case "retry":
		if t.sealedLAN {
			q.mu.Unlock()
			return errors.New("直传暂存已清除，请重新选择文件发送")
		}
		if t.view.State != "failed" {
			q.mu.Unlock()
			return errors.New("只有失败的任务可以重试")
		}
		t.gen++
		if t.cancel != nil {
			t.cancel()
			t.cancel = nil
		}
		t.resetPlan = true
		t.keepPartial = false
		t.published = false
		t.publishing = false
		t.view.Bytes = 0
		t.view.Completed = 0
		t.view.Total = t.entry.Size
		if t.dir {
			t.view.Total = 0
		}
		t.view.Speed = 0
		t.view.State = "queued"
		t.view.Message = "已重新排队"
		q.cond.Broadcast()
	case "cancel":
		if copyTerminal(t.view.State) {
			q.mu.Unlock()
			return nil
		}
		if t.publishing {
			q.mu.Unlock()
			return errors.New("任务正在发布结果，请稍后再试")
		}
		t.gen++
		t.keepPartial = false
		if t.cancel != nil {
			t.cancel()
			t.cancel = nil
		}
		t.view.State = "canceled"
		t.view.Speed = 0
		t.view.Message = "已取消"
		// A running worker cleans its own stage before marking running=false;
		// non-running tasks are handed to the same cleanup path here.
		if !t.running {
			cleanOutside = true
			toID, stage = t.toID, t.stage
		}
	case "dismiss":
		if !copyTerminal(t.view.State) {
			q.mu.Unlock()
			return errors.New("任务仍在进行中，请先取消再移除")
		}
		err := q.hideParcelLocked(t)
		delete(q.tasks, id)
		q.mu.Unlock()
		return err
	default:
		q.mu.Unlock()
		return ErrPath
	}
	if t.wake != nil {
		t.wake.Stop()
		t.wake = nil
		t.delay = 0
	}
	err := q.persistDeliveryLocked(t, false)
	q.mu.Unlock()
	if cleanOutside {
		q.cleanStage(toID, stage)
	}
	return err
}

func (q *CopyQueue) Close() {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	q.closed = true
	q.cancel()
	for _, t := range q.tasks {
		if t.wake != nil {
			t.wake.Stop()
		}
		if t.cancel != nil {
			t.cancel()
			t.cancel = nil
		}
	}
	q.cond.Broadcast()
	q.mu.Unlock()

	q.wg.Wait()
	q.closeOutbox()

	// Flush only directories we created. An offline SFTP server must not
	// delay service shutdown indefinitely.
	q.mu.Lock()
	keys := make([]copyStage, 0, len(q.stages))
	preserve := map[copyStage]bool{}
	for _, t := range q.tasks {
		if t.keepSealedStage() {
			preserve[copyStage{t.toID, t.stage}] = true
		}
	}
	for k := range q.stages {
		if preserve[k] {
			continue
		}
		keys = append(keys, k)
	}
	q.mu.Unlock()
	for _, k := range keys {
		q.cleanStage(k.device, k.path)
	}
	close(q.cleanStop)
	select {
	case <-q.cleanDone:
	case <-time.After(3 * time.Second):
	}
	// Unregister our revoke hook if we are still registered on the catalog.
	if q.unregisterHook != nil {
		q.unregisterHook()
	}
}

func (q *CopyQueue) worker() {
	defer q.wg.Done()
	for {
		q.mu.Lock()
		var next *copyTask
		for next == nil && !q.closed {
			for _, t := range q.tasks {
				if t.view.State == "queued" && !t.running && (next == nil || t.seq < next.seq) {
					next = t
				}
			}
			if next == nil {
				q.cond.Wait()
			}
		}
		if q.closed {
			q.mu.Unlock()
			return
		}
		ctx, cancel := context.WithCancel(q.ctx)
		next.gen++
		gen := next.gen
		next.cancel = cancel
		next.running = true
		next.keepPartial = false
		next.view.State = "running"
		next.view.Speed = 0
		if next.view.Message == "等待复制" || next.view.Message == "已继续排队" {
			next.view.Message = ""
		}
		q.mu.Unlock()

		q.execute(ctx, next, gen)

		q.mu.Lock()
		next.running = false
		next.releasePlanLocked()
		next.cancel = nil
		// Pausing followed immediately by cancel can race the final defer
		// in execute. Record the final decision under the same lock as Control.
		clean := next.view.State == "canceled" || next.permRevoked
		stage := next.stage
		q.cond.Broadcast()
		q.mu.Unlock()
		cancel()
		if clean {
			q.cleanStage(next.toID, stage)
		}
	}
}

// The worker alone owns its plan and chunk index until it exits, even
// after cancellation. An idempotency receipt needs none of this bulk data.
func (t *copyTask) releasePlanLocked() {
	if t.running || t.parcel == nil {
		return
	}
	if t.view.State == "done" || t.view.State == "canceled" || t.permRevoked || t.parcel.rec.Hidden {
		t.plan = nil
		t.dirs = nil
		t.parcel.blob = nil
		t.parcel.source = nil
	}
}

func (q *CopyQueue) stillRunning(t *copyTask, gen uint64) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	cur := q.tasks[t.view.ID]
	return !q.closed && cur == t && t.gen == gen &&
		(t.view.State == "running" || t.view.State == "waiting" || t.view.State == "verifying")
}

func (q *CopyQueue) setState(t *copyTask, gen uint64, state, msg string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.tasks[t.view.ID] != t || t.gen != gen || q.closed {
		return false
	}
	if t.view.State == "paused" || copyTerminal(t.view.State) {
		return false
	}
	t.view.State = state
	t.view.Message = msg
	if state != "running" {
		t.view.Speed = 0
	}
	return true
}

func (q *CopyQueue) updateProgress(t *copyTask, gen uint64, bytesNow int64, total int64, completed, files int, speed int64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.tasks[t.view.ID] != t || t.gen != gen || q.closed {
		return
	}
	t.view.Bytes = bytesNow
	t.view.Total = total
	t.view.Completed = completed
	if files > 0 {
		t.view.Files = files
	}
	if t.view.State == "running" {
		t.view.Speed = speed
	}
}

func (q *CopyQueue) finishFailed(t *copyTask, gen uint64, err error) {
	msg := copyErrorText(err)
	q.mu.Lock()
	if q.tasks[t.view.ID] != t || t.gen != gen || q.closed || t.view.State == "paused" {
		q.mu.Unlock()
		return
	}
	t.view.State = "failed"
	t.view.Speed = 0
	t.view.Message = msg
	if t.sealedLAN {
		t.view.Message += "，请重新发送"
	}
	if errors.Is(err, ErrPermissionExpired) {
		t.permRevoked = true
	}
	if t.cancel != nil {
		t.cancel()
		t.cancel = nil
	}
	t.gen++
	_ = q.persistDeliveryLocked(t, false)
	q.mu.Unlock()
	// Staging cleanup happens in execute's defer before running=false so a
	// concurrent retry never races with RemoveAll.
}

var ErrShareChanged = errors.New("设备的共享范围或磁盘已变化，请重新选择位置")

func copyErrorText(err error) string {
	switch {
	case errors.Is(err, ErrShareChanged):
		return ErrShareChanged.Error()
	case errors.Is(err, errReplacingSFTP):
		return errReplacingSFTP.Error()
	case errors.Is(err, ErrDeliveryStorage):
		return ErrDeliveryStorage.Error()
	case errors.Is(err, ErrExists):
		return "目标位置已存在同名文件或文件夹，未覆盖"
	case errors.Is(err, ErrConflict):
		return "源文件在复制期间发生变化，已停止，未发布不完整结果"
	case errors.Is(err, ErrPermissionExpired):
		return ErrPermissionExpired.Error()
	case errors.Is(err, ErrDenied):
		return "没有写入目标或复制权限，或设备为只读"
	case errors.Is(err, ErrPath):
		return "源路径或目标路径包含不支持的项目（如隐藏项、符号链接或受保护目录）"
	default:
		return "复制失败，请检查源文件、目标位置和可用空间后重试"
	}
}

func srcDevFor(q *CopyQueue, t *copyTask) *Device {
	if q.c == nil {
		return nil
	}
	if t.upload() != nil {
		return t.parcel.source
	}
	return q.c.Find(t.devID)
}

func (q *CopyQueue) taskAllowed(t *copyTask) bool {
	// Never hold q.mu here: the callback may itself inspect the queue.
	return t.allowed != nil && t.allowed()
}

func (q *CopyQueue) execute(ctx context.Context, t *copyTask, gen uint64) {
	rio := &copyRunIO{}
	stopWatch := make(chan struct{})
	defer close(stopWatch)
	go func() {
		select {
		case <-ctx.Done():
			rio.closeAll()
		case <-stopWatch:
		}
	}()

	// cleanupStage tracks the staging directory this run has written to.
	cleanupStage := t.stage
	shouldKeepStage := func() bool {
		q.mu.Lock()
		defer q.mu.Unlock()
		return q.closed || t.keepPartial && q.tasks[t.view.ID] == t
	}
	defer func() {
		rio.closeAll()
		if !shouldKeepStage() {
			q.cleanStage(t.toID, cleanupStage)
		}
	}()

	if ctx.Err() != nil || !q.stillRunning(t, gen) {
		return
	}
	if !q.taskAllowed(t) {
		q.finishFailed(t, gen, ErrPermissionExpired)
		return
	}
	dest := q.c.Find(t.toID)
	srcDev := srcDevFor(q, t)
	if dest == nil || srcDev == nil {
		q.finishFailed(t, gen, ErrDenied)
		return
	}
	q.c.probeForTransfer(srcDev)
	q.c.probeForTransfer(dest)
	if t.parcel != nil && (!dest.Info().Online || !srcDev.Info().Online) {
		msg := "等待接收设备上线，中心将自动投递"
		if !srcDev.Info().Online {
			msg = "等待来源设备上线，中心将自动投递"
		}
		q.setState(t, gen, "waiting", msg)
		q.waitForDevice(t, gen)
		return
	}
	if !q.deliveryBound(t, srcDev, dest) {
		q.finishFailed(t, gen, ErrShareChanged)
		return
	}
	if !copyDeviceWritable(dest, path.Dir(t.dstPath)) {
		q.finishFailed(t, gen, ErrDenied)
		return
	}
	if !copySourceAllowedByScope(srcDevFor(q, t), t.srcPath, t.dir) {
		q.finishFailed(t, gen, ErrDenied)
		return
	}
	if !dest.Info().Online || !srcDev.Info().Online {
		q.setState(t, gen, "waiting", "设备暂时离线，正在等待自动重连…")
		q.waitForDevice(t, gen)
		return
	}

	// Handle retry-reset before staging checks.
	q.mu.Lock()
	reset := t.resetPlan
	planned := t.planned
	q.mu.Unlock()
	if reset {
		q.cleanStage(t.toID, cleanupStage)
		newStage := temp(t.dstPath)
		q.mu.Lock()
		t.resetPlan = false
		t.stage = newStage
		q.mu.Unlock()
		cleanupStage = newStage
		planned = false
	}

	// Open destination connection if needed.
	dr := rio.dest()
	if dr == nil {
		d, err := dest.root()
		if err != nil || d == nil {
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return
			}
			q.setState(t, gen, "waiting", "无法连接目标设备，等待重试…")
			q.waitForDevice(t, gen)
			return
		}
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			d.Close()
			return
		}
		rio.setDest(d)
		if ctx.Err() != nil {
			return
		}
		dr = rio.dest()
		if dr == nil {
			// Closed concurrently by cancellation; never touch a nil or
			// already-closed handle below.
			return
		}
	}

	// Validate target parent folder and no-overwrite invariant.
	if ctx.Err() != nil {
		return
	}
	pf, err := folder(dr, path.Dir(t.dstPath))
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		if os.IsNotExist(err) || errors.Is(err, ErrPath) || errors.Is(err, ErrDenied) {
			q.finishFailed(t, gen, ErrPath)
			return
		}
		rio.closeDest()
		q.setState(t, gen, "waiting", "目标目录暂时不可访问，等待重试…")
		q.waitForDevice(t, gen)
		return
	}
	if pf != nil {
		pf.Close()
	}
	if err := absent(dr, t.dstPath); err != nil {
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, ErrExists) {
			q.finishFailed(t, gen, ErrExists)
			return
		}
		rio.closeDest()
		q.setState(t, gen, "waiting", "目标设备连接中断，等待恢复…")
		q.waitForDevice(t, gen)
		return
	}
	if t.sealedLAN {
		if st, e := inspect(dr, path.Join(cleanupStage, "payload")); e != nil || st.IsDir() != t.dir {
			if ctx.Err() != nil {
				return
			}
			if os.IsNotExist(e) || e == nil {
				q.finishFailed(t, gen, ErrConflict)
			} else {
				q.setState(t, gen, "waiting", "正在等待直传接收设备")
				q.waitForDevice(t, gen)
			}
			return
		}
	} else if err := q.ensureStage(dest, dr, cleanupStage); err != nil {
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, ErrDenied) || errors.Is(err, ErrExists) || errors.Is(err, ErrBusy) || os.IsPermission(err) {
			q.finishFailed(t, gen, err)
			return
		}
		rio.closeDest()
		q.setState(t, gen, "waiting", "目标暂不可写，等待重试…")
		q.waitForDevice(t, gen)
		return
	}

	if err := q.recordStage(t, gen, cleanupStage); err != nil {
		if !errors.Is(err, errCopyStopped) {
			q.finishFailed(t, gen, err)
		}
		return
	}
	// Build or resume the work plan (only one worker runs at a time).
	if !planned {
		if blob := t.upload(); blob != nil {
			t.plan = append([]copyFileJob(nil), blob.layout.jobs...)
			t.dirs = blob.layout.dirs
		} else if t.dir {
			plan, dirs, err := q.planFolder(ctx, srcDev, t.srcPath, func() bool {
				return q.stillRunning(t, gen) && q.taskAllowed(t)
			})
			if err != nil {
				if ctx.Err() != nil || errors.Is(err, errCopyStopped) {
					return
				}
				if isPermanentCopyErr(err) {
					q.finishFailed(t, gen, err)
					return
				}
				rio.closeSrc()
				q.setState(t, gen, "waiting", "读取源文件夹失败，等待重连后继续…")
				q.waitForDevice(t, gen)
				return
			}
			t.plan = plan
			t.dirs = dirs
		} else {
			t.plan = []copyFileJob{{rel: "", entry: t.entry}}
			t.dirs = nil
		}
		t.planned = true
		var sum int64
		for _, j := range t.plan {
			sum += j.entry.Size
		}
		t.totalBytes = sum
		q.updateProgress(t, gen, 0, sum, 0, len(t.plan), 0)
	}

	if err := q.copyJobs(ctx, rio, t, gen, srcDev); err != nil {
		if ctx.Err() != nil || errors.Is(err, errCopyStopped) || !q.stillRunning(t, gen) {
			return
		}
		if isPermanentCopyErr(err) {
			q.finishFailed(t, gen, err)
			return
		}
		// Transient failure: drop broken connections; keep staged bytes for resume.
		rio.closeSrc()
		if errors.Is(err, errDestBroken) {
			rio.closeDest()
		}
		q.setState(t, gen, "waiting", "传输连接中断，正在等待重连并断点续传…")
		q.waitForDevice(t, gen)
		return
	}

	// Copy complete: verify staged bytes and live source before publish.
	if !q.setState(t, gen, "verifying", "正在校验已复制的数据…") {
		return
	}
	err = q.verifyAndPublish(ctx, rio, t, gen, srcDev, dest)
	if err == nil {
		return
	}
	if ctx.Err() != nil || errors.Is(err, errCopyStopped) || !q.stillRunning(t, gen) {
		return
	}
	if isPermanentCopyErr(err) {
		q.finishFailed(t, gen, err)
		return
	}
	rio.closeSrc()
	if errors.Is(err, errDestBroken) {
		rio.closeDest()
	}
	q.setState(t, gen, "waiting", "校验时连接中断，等待恢复后继续…")
	q.waitForDevice(t, gen)
	return
}

// A large batch addressed to a sleeping laptop must not tie up every
// transfer slot. Release the worker and re-enter at the back of the queue.
func (q *CopyQueue) waitForDevice(t *copyTask, gen uint64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || t.gen != gen || t.view.State != "waiting" || q.tasks[t.view.ID] != t {
		return
	}
	t.keepPartial = true
	if t.upload() != nil && t.view.Bytes == 0 {
		t.view.Message = "已暂存到中心，等待接收设备上线"
	}
	if t.delay == 0 {
		t.delay = time.Second
	} else {
		t.delay = nextBackoff(t.delay)
	}
	if t.wake != nil {
		t.wake.Stop()
	}
	t.wake = time.AfterFunc(t.delay, func() {
		q.mu.Lock()
		defer q.mu.Unlock()
		if !q.closed && t.gen == gen && t.view.State == "waiting" && q.tasks[t.view.ID] == t {
			q.seq++
			t.seq = q.seq
			t.view.State = "queued"
			q.cond.Broadcast()
		}
	})
}

func nextBackoff(d time.Duration) time.Duration {
	d *= 2
	if d > 10*time.Second {
		return 10 * time.Second
	}
	return d
}

func (q *CopyQueue) sleepCtx(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-q.ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func isPermanentCopyErr(err error) bool {
	return errors.Is(err, ErrShareChanged) || errors.Is(err, errReplacingSFTP) || errors.Is(err, ErrDeliveryStorage) || errors.Is(err, ErrExists) || errors.Is(err, ErrConflict) || errors.Is(err, ErrPath) || errors.Is(err, ErrDenied) || errors.Is(err, ErrPermissionExpired)
}

func stagedFilePath(stage string, dir bool, rel string) string {
	base := path.Join(stage, "payload")
	if dir {
		return path.Join(base, rel)
	}
	return base
}

func sourceFilePath(t *copyTask, job *copyFileJob) string {
	if t.dir {
		return path.Join(t.srcPath, job.rel)
	}
	return t.srcPath
}

// planFolder enumerates live source files. Hidden, symlinked and protected
// entries are skipped (never followed, never staged, never leaked).
func (q *CopyQueue) planFolder(ctx context.Context, src *Device, rootRel string, ok func() bool) ([]copyFileJob, []string, error) {
	r, err := src.root()
	if err != nil {
		return nil, nil, err
	}
	defer r.Close()
	if !src.Info().Online || src.checkLive(r) != nil {
		return nil, nil, ErrChanged
	}
	st, err := inspect(r, rootRel)
	if err != nil || !st.IsDir() {
		return nil, nil, ErrPath
	}
	var jobs []copyFileJob
	dirs := []string{""}
	var walk func(rel string) error
	walk = func(rel string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !ok() {
			return errCopyStopped
		}
		p := path.Join(rootRel, rel)
		f, err := folder(r, p)
		if err != nil {
			return err
		}
		entries, err := f.ReadDir(-1)
		f.Close()
		if err != nil {
			return err
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, e := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			name := e.Name()
			if !safe(name) || e.Type()&os.ModeSymlink != 0 {
				continue
			}
			info, err := e.Info()
			if err != nil {
				return err
			}
			if unsafeEntry(info) || r.deny != nil && r.deny(path.Join(p, name), info) {
				continue
			}
			childRel := path.Join(rel, name)
			if info.IsDir() {
				dirs = append(dirs, childRel)
				if err := walk(childRel); err != nil {
					return err
				}
			} else if info.Mode().IsRegular() {
				jobs = append(jobs, copyFileJob{
					rel:   childRel,
					entry: Entry{Path: path.Join(rootRel, childRel), Size: info.Size(), Modified: info.ModTime().UTC()},
				})
			}
		}
		return nil
	}
	if err := walk(""); err != nil {
		return nil, nil, err
	}
	return jobs, dirs, nil
}

func mkdirStageParents(r *storage, stage, relDir string) error {
	cur := path.Join(stage, "payload")
	if err := r.Mkdir(cur, 0700); err != nil && !os.IsExist(err) {
		if st, serr := inspect(r, cur); serr != nil || !st.IsDir() {
			return err
		}
	}
	if relDir == "" || relDir == "." {
		return nil
	}
	for _, part := range strings.Split(relDir, "/") {
		if !safe(part) {
			return ErrPath
		}
		cur = path.Join(cur, part)
		if err := r.Mkdir(cur, 0700); err != nil && !os.IsExist(err) {
			if st, serr := inspect(r, cur); serr != nil || !st.IsDir() {
				return err
			}
		}
	}
	return nil
}

func (q *CopyQueue) openSource(r *storage, p string, want Entry) (fileReader, error) {
	if r == nil {
		return nil, errSourceBroken
	}
	st, err := inspect(r, p)
	if err != nil {
		return nil, ErrConflict
	}
	if !st.Mode().IsRegular() || st.Size() != want.Size || !st.ModTime().Equal(want.Modified) {
		return nil, ErrConflict
	}
	f, err := r.Open(p)
	if err != nil {
		return nil, err
	}
	if f == nil {
		return nil, errSourceBroken
	}
	fst, err := f.Stat()
	if err != nil || fst.Size() != want.Size || !fst.ModTime().Equal(want.Modified) {
		f.Close()
		return nil, ErrConflict
	}
	return f, nil
}

// prepareWriter positions the destination writer at job.offset. When resuming
// an existing partial file it hashes the already-written prefix and seek-verifies
// a trailing window against the source before writing any new byte.
func (q *CopyQueue) prepareWriter(ctx context.Context, rio *copyRunIO, dr *storage, staged string, sf fileReader, job *copyFileJob) error {
	if ctx.Err() != nil {
		return errCopyStopped
	}
	if dr == nil {
		return errDestBroken
	}
	offset := job.offset
	if offset == 0 {
		rio.closeDestWriter()
		if _, err := dr.Lstat(staged); err == nil {
			if err := dr.Remove(staged); err != nil {
				if ctx.Err() != nil {
					return errCopyStopped
				}
				return errDestBroken
			}
		} else if !os.IsNotExist(err) {
			if ctx.Err() != nil {
				return errCopyStopped
			}
			return errDestBroken
		}
		w, err := dr.OpenFile(staged, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			if ctx.Err() != nil {
				return errCopyStopped
			}
			return errDestBroken
		}
		if w == nil {
			return errDestBroken
		}
		rio.setWriter(w)
		job.hasherSum = sha256.New()
		return nil
	}

	if sf == nil {
		return errSourceBroken
	}
	st, err := dr.Lstat(staged)
	if err != nil || !st.Mode().IsRegular() || st.Size() != offset {
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return q.prepareWriterFresh(rio, dr, staged, job)
	}

	// Open existing partial for writing at exact offset. Local os.Root allows
	// O_WRONLY without O_CREATE; restricted remote agents only permit
	// O_CREATE|O_EXCL and fall back to a clean single-file restart.
	w, oerr := dr.OpenFile(staged, os.O_WRONLY, 0600)
	if oerr != nil {
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return q.prepareWriterFresh(rio, dr, staged, job)
	}
	if w == nil {
		return errDestBroken
	}
	seeker, ok := w.(io.Seeker)
	if !ok {
		w.Close()
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return q.prepareWriterFresh(rio, dr, staged, job)
	}
	if pos, serr := seeker.Seek(offset, io.SeekStart); serr != nil || pos != offset {
		w.Close()
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return q.prepareWriterFresh(rio, dr, staged, job)
	}

	// Hash existing prefix [0, offset) of staged partial for full-file manifest.
	h := sha256.New()
	pf, err := dr.Open(staged)
	if err != nil {
		w.Close()
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return errDestBroken
	}
	nh, herr := io.CopyN(h, cancellable{ctx, pf}, offset)
	pf.Close()
	if herr != nil || nh != offset || ctx.Err() != nil {
		w.Close()
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return q.prepareWriterFresh(rio, dr, staged, job)
	}

	// Seek-verify trailing window against the live source.
	back := minInt64(offset, copyTailBytes)
	start := offset - back
	if _, err := sf.Seek(start, io.SeekStart); err != nil {
		w.Close()
		return errSourceBroken
	}
	a := make([]byte, back)
	if _, err := io.ReadFull(cancellable{ctx, sf}, a); err != nil {
		w.Close()
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return errSourceBroken
	}
	pf, err = dr.Open(staged)
	if err != nil {
		w.Close()
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return errDestBroken
	}
	if _, err := pf.Seek(start, io.SeekStart); err != nil {
		pf.Close()
		w.Close()
		return q.prepareWriterFresh(rio, dr, staged, job)
	}
	b := make([]byte, back)
	_, rerr := io.ReadFull(cancellable{ctx, pf}, b)
	pf.Close()
	if rerr != nil || ctx.Err() != nil || !bytes.Equal(a, b) {
		w.Close()
		if ctx.Err() != nil {
			return errCopyStopped
		}
		return q.prepareWriterFresh(rio, dr, staged, job)
	}
	if _, err := sf.Seek(offset, io.SeekStart); err != nil {
		w.Close()
		return errSourceBroken
	}
	rio.setWriter(w)
	job.hasherSum = h
	return nil
}

func (q *CopyQueue) prepareWriterFresh(rio *copyRunIO, dr *storage, staged string, job *copyFileJob) error {
	if dr == nil {
		return errDestBroken
	}
	rio.closeDestWriter()
	if err := dr.Remove(staged); err != nil && !os.IsNotExist(err) {
		return errDestBroken
	}
	w, err := dr.OpenFile(staged, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errDestBroken
	}
	if w == nil {
		return errDestBroken
	}
	rio.setWriter(w)
	job.offset = 0
	job.hasherSum = sha256.New()
	return nil
}

func minInt64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

func sumJobsProgress(plan []copyFileJob) (int64, int) {
	var b int64
	done := 0
	for _, j := range plan {
		b += j.offset
		if j.done {
			done++
		}
	}
	return b, done
}

func (q *CopyQueue) copyJobs(ctx context.Context, rio *copyRunIO, t *copyTask, gen uint64, srcDev *Device) error {
	if t.sealedLAN {
		return nil
	}
	// Materialize directory entries (including empty directories) in staging.
	if t.dir {
		dr := rio.dest()
		if dr == nil {
			if ctx.Err() != nil {
				return errCopyStopped
			}
			return errDestBroken
		}
		dirs := append([]string(nil), t.dirs...)
		sort.Slice(dirs, func(i, j int) bool { return dirs[i] < dirs[j] })
		for _, d := range dirs {
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			if err := mkdirStageParents(dr, t.stage, d); err != nil {
				if ctx.Err() != nil {
					return errCopyStopped
				}
				return errDestBroken
			}
		}
	}
	buf := make([]byte, copyChunkSize)
	lastSpeedUpdate := time.Now()
	lastSpeedBytes := int64(0)
	var speed float64
	lastAllowedCheck := time.Now()

	for i := range t.plan {
		job := &t.plan[i]
		if job.done {
			continue
		}
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		if !q.taskAllowed(t) {
			return ErrPermissionExpired
		}
		srcPath := sourceFilePath(t, job)
		staged := stagedFilePath(t.stage, t.dir, job.rel)
		if job.offset == 0 && t.dir {
			relDir := ""
			if t.dir {
				relDir = path.Dir(job.rel)
			}
			dr := rio.dest()
			if dr == nil {
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				return errDestBroken
			}
			if err := mkdirStageParents(dr, t.stage, relDir); err != nil {
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				return errDestBroken
			}
		}

		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		if dr := rio.dest(); dr != nil {
			sent, err := q.peerJob(ctx, t, gen, srcDev, job, dr)
			if err != nil {
				return err
			}
			if sent {
				continue
			}
		}
		var sf fileReader
		var err error
		if blob := t.upload(); blob != nil {
			sf, err = blob.open(job.entry)
		} else {
			if srcDev == nil {
				return errSourceBroken
			}
			srcR := rio.source()
			if srcR == nil {
				if !srcDev.Info().Online {
					return errSourceBroken
				}
				r, rerr := srcDev.root()
				if rerr != nil || r == nil {
					if ctx.Err() != nil || !q.stillRunning(t, gen) {
						return errCopyStopped
					}
					return errSourceBroken
				}
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					r.Close()
					return errCopyStopped
				}
				rio.setSrc(r)
				srcR = rio.source()
				if srcR == nil {
					// Closed concurrently by cancellation.
					return errCopyStopped
				}
			}
			if ctx.Err() != nil {
				return errCopyStopped
			}
			if srcDev.checkLive(srcR) != nil {
				rio.closeSrc()
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				return errSourceBroken
			}
			sf, err = q.openSource(srcR, srcPath, job.entry)
		}
		if err != nil {
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			if errors.Is(err, ErrConflict) || errors.Is(err, ErrPath) {
				return ErrConflict
			}
			rio.closeSrc()
			return errSourceBroken
		}
		if sf == nil {
			return errSourceBroken
		}
		rio.setSF(sf)
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			rio.closeSF()
			return errCopyStopped
		}

		dr := rio.dest()
		if dr == nil {
			rio.closeSF()
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			return errDestBroken
		}
		err = q.prepareWriter(ctx, rio, dr, staged, sf, job)
		if err != nil {
			rio.closeSF()
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			if errors.Is(err, errSourceBroken) {
				rio.closeSrc()
			}
			return err
		}
		// sf may have been closed concurrently by closeSF from cancellation;
		// Seek on a closed *os.File / *sftp.File returns os.ErrClosed safely.
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			rio.closeSF()
			return errCopyStopped
		}
		if _, err := sf.Seek(job.offset, io.SeekStart); err != nil {
			rio.closeSF()
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			rio.closeSrc()
			return errSourceBroken
		}

		for job.offset < job.entry.Size {
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			if time.Since(lastAllowedCheck) > time.Second {
				if !q.taskAllowed(t) {
					return ErrPermissionExpired
				}
				lastAllowedCheck = time.Now()
			}
			if herr := q.runTestHook("read", t.devID, srcPath, job.offset); herr != nil {
				if errors.Is(herr, errCopyStopped) || ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				if isPermanentCopyErr(herr) {
					return herr
				}
				rio.closeSrc()
				rio.closeDestWriter()
				return errSourceBroken
			}
			want := minInt64(int64(len(buf)), job.entry.Size-job.offset)
			n, rerr := io.ReadFull(cancellable{ctx, sf}, buf[:want])
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			if n > 0 {
				w := rio.writer()
				if w == nil {
					if ctx.Err() != nil || !q.stillRunning(t, gen) {
						return errCopyStopped
					}
					return errDestBroken
				}
				written := 0
				for written < n {
					if ctx.Err() != nil || !q.stillRunning(t, gen) {
						return errCopyStopped
					}
					nw, werr := w.Write(buf[written:n])
					if nw > 0 {
						if job.hasherSum != nil {
							_, _ = job.hasherSum.Write(buf[written : written+nw])
						}
						written += nw
						job.offset += int64(nw)
					}
					if werr != nil || nw == 0 {
						rio.closeDestWriter()
						if ctx.Err() != nil || !q.stillRunning(t, gen) {
							return errCopyStopped
						}
						rio.closeDest()
						return errDestBroken
					}
				}
			}
			if rerr != nil {
				if t.upload() != nil && ctx.Err() == nil {
					return ErrConflict
				}
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				rio.closeSrc()
				// Keep destination staged partial for resume.
				rio.closeDestWriter()
				return errSourceBroken
			}

			now := time.Now()
			if now.Sub(lastSpeedUpdate) >= 200*time.Millisecond || job.offset == job.entry.Size {
				bytesNow, _ := sumJobsProgress(t.plan)
				dt := now.Sub(lastSpeedUpdate).Seconds()
				if dt > 0 {
					inst := float64(bytesNow-lastSpeedBytes) / dt
					speed = 0.5*speed + 0.5*inst
				}
				lastSpeedBytes, lastSpeedUpdate = bytesNow, now
			}
			bytesNow, doneCount := sumJobsProgress(t.plan)
			q.updateProgress(t, gen, bytesNow, t.totalBytes, doneCount, len(t.plan), int64(speed))
		}

		rio.closeSF()
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		// Verify source file metadata after reading it fully.
		if t.upload() == nil {
			srcR := rio.source()
			if srcR == nil {
				if ctx.Err() != nil {
					return errCopyStopped
				}
				return errSourceBroken
			}
			stAfter, serr := inspect(srcR, srcPath)
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			if serr != nil || stAfter.Size() != job.entry.Size || !stAfter.ModTime().Equal(job.entry.Modified) {
				return ErrConflict
			}
		}
		w := rio.writer()
		if w != nil {
			if err := w.Sync(); err != nil {
				rio.closeDestWriter()
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				rio.closeDest()
				return errDestBroken
			}
		}
		rio.closeDestWriter()
		if job.hasherSum != nil {
			copy(job.hash[:], job.hasherSum.Sum(nil))
			job.hasherSum = nil
		}
		job.done = true
		bytesNow, doneCount := sumJobsProgress(t.plan)
		q.updateProgress(t, gen, bytesNow, t.totalBytes, doneCount, len(t.plan), int64(speed))
	}
	return nil
}

// Metadata can remain unchanged across replacements (notably on SFTP,
// whose timestamps can have one-second precision). The destination hash
// proves only what we sent. Reread every live source, including completed
// files in a resumed folder, before allowing the final rename.
func (q *CopyQueue) verifySources(ctx context.Context, rio *copyRunIO, src *storage, t *copyTask, gen uint64) error {
	buf := make([]byte, copyChunkSize)
	lastCheck := time.Now()
	for i := range t.plan {
		job := &t.plan[i]
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		p := sourceFilePath(t, job)
		if job.direct {
			if t.sealedLAN {
				// The receiver verified these hashes against the original upload.
				continue
			}
			if sum, ok := localProof(ctx, q.c.Find(t.devID).peer(), p, job.entry.Size); ok {
				if sum != job.hash {
					return ErrConflict
				}
				continue
			}
		}
		var f fileReader
		var err error
		if blob := t.upload(); blob != nil {
			f, err = blob.open(job.entry)
		} else {
			f, err = q.openSource(src, p, job.entry)
		}
		if err != nil {
			if isPermanentCopyErr(err) || os.IsNotExist(err) || os.IsPermission(err) {
				return ErrConflict
			}
			return errSourceBroken
		}
		if f == nil {
			return errSourceBroken
		}
		rio.setSF(f)
		h := sha256.New()
		remaining := job.entry.Size
		for remaining > 0 {
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				rio.closeSF()
				return errCopyStopped
			}
			if time.Since(lastCheck) >= time.Second {
				if !q.taskAllowed(t) {
					rio.closeSF()
					return ErrPermissionExpired
				}
				lastCheck = time.Now()
			}
			n, err := io.ReadFull(cancellable{ctx, f}, buf[:min(remaining, int64(len(buf)))])
			if err != nil {
				rio.closeSF()
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				if t.upload() != nil || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
					return ErrConflict
				}
				return errSourceBroken
			}
			_, _ = h.Write(buf[:n])
			remaining -= int64(n)
		}
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			rio.closeSF()
			return errCopyStopped
		}
		st, err := f.Stat()
		rio.closeSF()
		if err != nil {
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			return errSourceBroken
		}
		if st.Size() != job.entry.Size || !st.ModTime().Equal(job.entry.Modified) || !bytes.Equal(h.Sum(nil), job.hash[:]) {
			return ErrConflict
		}
	}
	return nil
}

func (q *CopyQueue) verifyAndPublish(ctx context.Context, rio *copyRunIO, t *copyTask, gen uint64, srcDev *Device, dest *Device) error {
	if !copyDeviceWritable(dest, path.Dir(t.dstPath)) || !copySourceAllowedByScope(srcDev, t.srcPath, t.dir) {
		return ErrDenied
	}
	if !q.taskAllowed(t) {
		return ErrPermissionExpired
	}
	sent := manifest{}
	for _, j := range t.plan {
		if !j.done {
			return ErrConflict
		}
		sent[j.rel] = fingerprint{Size: j.entry.Size, Hash: j.hash}
	}
	if t.dir {
		for _, d := range t.dirs {
			sent[d] = fingerprint{Dir: true}
		}
	}

	dr := rio.dest()
	if dr == nil {
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		return errDestBroken
	}
	// Hash all staged destination files and compare against sent manifest.
	var verifier *lanPeer
	var direct, relayed bool
	for _, j := range t.plan {
		if j.direct {
			direct = true
		} else if j.entry.Size > 0 {
			relayed = true
		}
	}
	if direct {
		verifier = dest.peer()
	}
	q.mu.Lock()
	if t.gen == gen {
		switch {
		case direct && relayed:
			t.view.Route = "mixed"
		case direct:
			t.view.Route = "lan"
		default:
			t.view.Route = "relay"
		}
	}
	q.mu.Unlock()
	copied, err := verifiedTree(ctx, dr, path.Join(t.stage, "payload"), nil, "", verifier)
	if err != nil {
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		return errDestBroken
	}
	if ctx.Err() != nil || !q.stillRunning(t, gen) {
		return errCopyStopped
	}
	if !maps.Equal(sent, copied) {
		return ErrConflict
	}

	// Verify live source has not changed during the copy.
	srcR := rio.source()
	if t.upload() == nil {
		if srcDev == nil {
			return errSourceBroken
		}
		if srcR == nil {
			r, err := srcDev.root()
			if err != nil || r == nil {
				if ctx.Err() != nil || !q.stillRunning(t, gen) {
					return errCopyStopped
				}
				return errSourceBroken
			}
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				r.Close()
				return errCopyStopped
			}
			rio.setSrc(r)
			srcR = rio.source()
			if srcR == nil {
				return errCopyStopped
			}
		}
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		if srcDev.checkLive(srcR) != nil || dest.checkLive(dr) != nil {
			if ctx.Err() != nil || !q.stillRunning(t, gen) {
				return errCopyStopped
			}
			return errSourceBroken
		}
		if !t.dir {
			st, err := inspect(srcR, t.srcPath)
			if err != nil {
				return ErrConflict
			}
			if st.Size() != t.plan[0].entry.Size || !st.ModTime().Equal(t.plan[0].entry.Modified) {
				return ErrConflict
			}
		} else {
			livePlan, liveDirs, err := q.planFolder(ctx, srcDev, t.srcPath, func() bool {
				return q.stillRunning(t, gen) && q.taskAllowed(t)
			})
			if err != nil {
				if ctx.Err() != nil || errors.Is(err, errCopyStopped) {
					return errCopyStopped
				}
				if isPermanentCopyErr(err) || os.IsNotExist(err) {
					return ErrConflict
				}
				return errSourceBroken
			}
			if len(livePlan) != len(t.plan) || len(liveDirs) != len(t.dirs) {
				return ErrConflict
			}
			for i := range livePlan {
				if livePlan[i].rel != t.plan[i].rel || livePlan[i].entry.Size != t.plan[i].entry.Size || !livePlan[i].entry.Modified.Equal(t.plan[i].entry.Modified) {
					return ErrConflict
				}
			}
		}

	} else if dest.checkLive(dr) != nil {
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		return errDestBroken
	}
	if err := ctx.Err(); err != nil {
		return errCopyStopped
	}
	// Recheck permission outside any queue or writer lock.
	if !q.taskAllowed(t) {
		return ErrPermissionExpired
	}
	if !q.deliveryBound(t, srcDev, dest) {
		return ErrShareChanged
	}
	if !copyDeviceWritable(dest, path.Dir(t.dstPath)) {
		return ErrDenied
	}
	// Reject nested destination aliases of the same directory.
	if t.dir && t.upload() == nil {
		orig, err := inspect(srcR, t.srcPath)
		if err != nil {
			return ErrConflict
		}
		for p := path.Dir(t.dstPath); ; p = path.Dir(p) {
			st, err := dr.Stat(p)
			if err != nil {
				return errDestBroken
			}
			if srcR.client == nil && dr.client == nil && os.SameFile(orig, st) {
				return ErrPath
			}
			if p == "." {
				break
			}
		}
	}

	if herr := q.runTestHook("before-publish", t.toID, t.dstPath, 0); herr != nil {
		if isPermanentCopyErr(herr) {
			return herr
		}
		return errCopyStopped
	}

	if err := q.verifySources(ctx, rio, srcR, t, gen); err != nil {
		return err
	}

	// Acquire destination writer lock in bounded slices so cancel/pause stays
	// responsive and never deadlocks with other Apply calls.
	for !dest.writer.TryLock() {
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		if !q.sleepCtx(ctx, 100*time.Millisecond) {
			return errCopyStopped
		}
	}
	defer dest.writer.Unlock()

	// Final commit under destination writer lock. publish() uses no-replace
	// atomic rename so an existing destination is never overwritten.
	if ctx.Err() != nil || !q.stillRunning(t, gen) {
		return errCopyStopped
	}
	tmp := path.Join(t.stage, "payload")
	if err := absent(dr, t.dstPath); err != nil {
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		return err
	}
	useLink, err := copyPublishMethod(dr, t.stage, t.dir)
	if err != nil {
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		return err
	}
	publishing := false
	defer func() {
		if publishing {
			q.mu.Lock()
			t.publishing = false
			q.mu.Unlock()
		}
	}()
	dest.captureRelocation(dr)
	err = publishChecked(dr, tmp, t.dstPath, useLink, func() error {
		// The writer could have been busy for minutes. Recheck the initiating
		// session, task generation and devices at the last cancellable boundary.
		if ctx.Err() != nil || !q.stillRunning(t, gen) {
			return errCopyStopped
		}
		if !q.taskAllowed(t) {
			return ErrPermissionExpired
		}
		if !q.deliveryBound(t, srcDev, dest) || srcDevFor(q, t) != srcDev || q.c.Find(t.toID) != dest || !copySourceAllowedByScope(srcDev, t.srcPath, t.dir) || !copyDeviceWritable(dest, path.Dir(t.dstPath)) {
			return ErrDenied
		}
		q.mu.Lock()
		if q.closed || q.tasks[t.view.ID] != t || t.gen != gen || t.permRevoked || t.view.State != "verifying" || ctx.Err() != nil {
			q.mu.Unlock()
			return errCopyStopped
		}
		// From this point the no-replace rename is in flight. A cancellation
		// must not report success after the destination has been committed.
		if err := q.persistDeliveryLocked(t, true); err != nil {
			q.mu.Unlock()
			return err
		}
		t.publishing = true
		q.mu.Unlock()
		publishing = true
		return nil
	})
	if err != nil {
		if publishing && !q.taskAllowed(t) {
			return ErrPermissionExpired
		}
		return err
	}
	stillAllowed := q.taskAllowed(t)
	if err := dr.Remove(t.stage); err == nil || os.IsNotExist(err) {
		q.forgetStage(copyStage{dest.ID, t.stage})
	}

	doneBytes := t.totalBytes
	q.mu.Lock()
	if cur := q.tasks[t.view.ID]; cur == t {
		t.published = true
		t.view.State = "done"
		t.view.Finished = time.Now().UTC()
		if t.view.Route == "" {
			t.view.Route = "relay"
		}
		t.view.Bytes = doneBytes
		t.view.Speed = 0
		if t.dir {
			t.view.Completed = t.view.Files
		}
		t.view.Message = "已复制并校验完成"
		if t.parcel != nil {
			t.view.Message = "已送达并校验完成"
		}
		if !stillAllowed || t.permRevoked {
			t.permRevoked = true
			t.view.Message = "已送达。撤权前已发出写入，接收端已确认"
		}
		if t.parcel != nil {
			if q.persistDeliveryLocked(t, false) != nil {
				t.view.Message = "已送达，中心记录未保存"
			}
		}
	}
	q.mu.Unlock()

	// Refresh destination index; publication already succeeded atomically, so
	// a refresh failure only delays index visibility and is reported in Message.
	if dest.rescan(dr, pathDirOf(t.dstPath)) != nil {
		q.mu.Lock()
		if q.tasks[t.view.ID] == t && t.view.State == "done" && !t.permRevoked {
			t.view.Message += "（请打开目标目录更新索引）"
		}
		q.mu.Unlock()
	}
	return nil
}
