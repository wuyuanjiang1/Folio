package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"

	di "github.com/cloudreve/Cloudreve/v4/pkg/deviceindex"
)

func localPairKeyFromLink(l di.Link) localPairKey {
	return localPairKey{ID: l.ID, Pin: l.Pin, Secret: l.Secret, Address: l.Address}
}

// Only this domain-specific key reaches the desktop picker. It cannot be
// used to authenticate to the center or to open the download queue.
func deliveryCacheKey(l di.Link) string {
	if l.ID == "" || l.Secret == "" {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte("folio/confirmed-destinations/v1\x00"+pairDigest(localPairKeyFromLink(l)))))
}

func openLocalExplorer(ctx context.Context, key localPairKey) (queueExplorer, error) {
	l := di.Link{Address: key.Address, Pin: key.Pin, ID: key.ID, Secret: key.Secret}
	c, err := l.OpenExplorer(ctx)
	if err != nil {
		return nil, mapLocalExplorerError(err)
	}
	return c, nil
}

func mapLocalExplorerError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, di.ErrDenied) {
		return errSourceDenied
	}
	if errors.Is(err, di.ErrUnpaired) {
		return fmt.Errorf("%w: %v", errUnpairedLocal, di.ErrUnpaired)
	}
	return err
}

// localTasksHandle returns the queue. It NEVER calls newLocalQueue while
// holding m.Lock, because loadPersisted's keyFn acquires m.Lock itself.
func (m *manager) localTasksHandle() *localQueue {
	m.Lock()
	existing := m.localQ
	m.Unlock()
	if existing != nil {
		return existing
	}

	exeDir := ""
	if m.exe != "" {
		exeDir = filepath.Dir(m.exe)
	}
	keyFn := func() localPairKey {
		m.Lock()
		defer m.Unlock()
		return localPairKeyFromLink(m.cfg.Link)
	}
	candidate := newLocalQueue(m.dir, exeDir, exclusions, openLocalExplorer, keyFn, di.PublishDownload)

	m.Lock()
	if m.localQ == nil {
		m.localQ = candidate
		m.Unlock()
		return candidate
	}
	winner := m.localQ
	m.Unlock()
	candidate.close()
	return winner
}

// localQueueSubmit is called ONLY by Op=localQueue which is reachable solely
// from the native host's queue_downloads command (never whitelisted for UI rpc).
func (m *manager) localQueueSubmit(r request) (any, error) {
	if r.Destination == "" {
		return nil, errors.New("缺少本机保存目录。")
	}
	if len(r.Items) == 0 {
		return nil, errors.New("下载项目格式无效。")
	}
	m.Lock()
	key := localPairKeyFromLink(m.cfg.Link)
	m.Unlock()
	q := m.localTasksHandle()
	if err := q.submit(key, r.Items, r.Destination); err != nil {
		return nil, err
	}
	return true, nil
}

func (m *manager) localTasksAction(r request) (any, error) {
	m.Lock()
	key := localPairKeyFromLink(m.cfg.Link)
	m.Unlock()
	q := m.localTasksHandle()
	return q.action(r.Code, key)
}

// noteLocalQueueSaved is called from m.save which ALREADY holds m.Lock.
// Do not acquire m.Lock here.
func (m *manager) noteLocalQueueSaved(oldLink, newLink di.Link) {
	q := m.localQ
	if q == nil {
		return
	}
	oldK := localPairKeyFromLink(oldLink)
	newK := localPairKeyFromLink(newLink)
	if oldK != newK {
		q.onPairChanged(newK)
	}
}

func (m *manager) closeLocalQueue() {
	m.Lock()
	q := m.localQ
	m.Unlock()
	if q != nil {
		q.close()
	}
}

// localPipeMode acquires m.Lock itself; callers must NOT hold m.Lock.
func (m *manager) localPipeMode() bool {
	m.Lock()
	defer m.Unlock()
	return m.isDesktopSession()
}

// startLocalQueueOnPipe must be called WITHOUT holding m.Lock.
func (m *manager) startLocalQueueOnPipe() {
	if !m.localPipeMode() {
		return
	}
	q := m.localTasksHandle()
	q.restore()
}
