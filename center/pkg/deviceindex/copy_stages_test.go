package deviceindex

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestCopyQueueNeverAdoptsAnUnownedStage(t *testing.T) {
	c, _, d := queueFixture(t)
	q := NewCopyQueue(c)
	defer q.Close()
	r, err := d.root()
	must(t, err)
	defer r.Close()
	stage := temp("out.txt")
	dir := filepath.Join(d.Root, stage)
	must(t, os.Mkdir(dir, 0700))
	canary := filepath.Join(dir, "keep.txt")
	must(t, os.WriteFile(canary, []byte("keep"), 0600))
	if err = q.ensureStage(d, r, stage); !errors.Is(err, ErrExists) {
		t.Fatal("unowned staging directory adopted", err)
	}
	q.cleanStage(d.ID, stage)
	q.Close()
	if b, err := os.ReadFile(canary); err != nil || string(b) != "keep" {
		t.Fatal("removed unrelated file", err)
	}
}

func TestCopyQueueCleanupDoesNotBlockLogout(t *testing.T) {
	c := &Catalog{}
	must(t, c.initHub(t.TempDir()))
	d := newRemote(Spec{ID: "offline", Kind: "agent"})
	c.hub.items[d.ID] = d
	q := NewCopyQueue(c)
	defer q.Close()
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	q.setTestHook(func(event, _, _ string, _ int64) error {
		if event == "cleanup-stage" {
			close(entered)
			<-release
			return os.ErrDeadlineExceeded
		}
		return nil
	})
	id := key()
	k := copyStage{d.ID, temp("target.txt")}
	q.mu.Lock()
	q.stages[k] = &stageRecord{dest: d}
	q.tasks[id] = &copyTask{owner: "account/1", view: CopyTask{ID: id, State: "paused"}, stage: k.path, toID: k.device}
	q.mu.Unlock()
	done := make(chan struct{})
	go func() { q.RevokeOwner("account/1"); close(done) }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("missing network cleanup")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("logout waited for storage")
	}
	must(t, q.Control("account/1", id, "dismiss"))
	q.mu.Lock()
	pending := q.stages[k] != nil && q.stages[k].pending
	q.mu.Unlock()
	if !pending {
		t.Fatal("dismiss discarded pending cleanup")
	}
	unblock()
}
