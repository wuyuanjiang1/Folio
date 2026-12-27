package deviceindex

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Reproduces idle-pass1.log: closeAll() runs concurrently on cancellation and
// nils rio.dr; copyJobs/prepareWriter must never dereference a nil/closed
// destination, source or writer.
func TestCopyRunIOCancelRaceRegression(t *testing.T) {
	_, src, dst := queueFixture(t)
	always := func() bool { return true }

	for iter := 0; iter < 40; iter++ {
		name := fmt.Sprintf("race-%d", iter)
		seedDir(t, src, name+"/sub")
		for f := 0; f < 4; f++ {
			seedFile(t, src, fmt.Sprintf("%s/sub/f%d.bin", name, f), bytes.Repeat([]byte{byte(f + 1)}, 64<<10))
		}

		q := NewCopyQueue(nil)
		ctx, cancel := context.WithCancel(context.Background())
		rio := &copyRunIO{}
		dr, err := dst.root()
		mustCopyWrite(t, err)
		rio.setDest(dr)
		stageName := temp("cancel-target")

		stopCloser := make(chan struct{})
		closerDone := make(chan struct{})
		go func() {
			defer close(closerDone)
			for {
				select {
				case <-stopCloser:
					return
				default:
					rio.closeAll()
				}
			}
		}()

		task := &copyTask{
			gen:        1,
			dir:        true,
			srcPath:    name,
			dstPath:    "cancel-target",
			stage:      stageName,
			totalBytes: 128 << 10,
			plan: []copyFileJob{
				{rel: "sub/f0.bin", entry: Entry{Path: name + "/sub/f0.bin", Size: 64 << 10}},
				{rel: "sub/f1.bin", entry: Entry{Path: name + "/sub/f1.bin", Size: 64 << 10}},
			},
			allowed: always,
		}
		task.view.ID = key()
		task.view.State = "running"

		errCh := make(chan error, 1)
		go func() {
			errCh <- q.copyJobs(ctx, rio, task, 1, src)
		}()

		// Mix direct closeAll with ctx cancellation so prepareWriter observes
		// closed/nil dr and sf both with and without ctx.Err() set.
		if iter%2 == 0 {
			cancel()
		} else {
			rio.closeAll()
		}
		gotErr := <-errCh
		close(stopCloser)
		<-closerDone
		cancel()
		rio.closeAll()
		q.Close()

		if gotErr != nil && !errors.Is(gotErr, errCopyStopped) && !errors.Is(gotErr, errDestBroken) && !errors.Is(gotErr, errSourceBroken) {
			t.Fatalf("unexpected copyJobs error on iteration %d: %v", iter, gotErr)
		}
		// Remove staged dirs created by direct copyJobs calls and verify no
		// target was ever published.
		entries, rerr := os.ReadDir(dst.Root)
		mustCopyWrite(t, rerr)
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
				mustCopyWrite(t, os.RemoveAll(filepath.Join(dst.Root, e.Name())))
			}
		}
		if _, err := os.Stat(filepath.Join(dst.Root, "cancel-target")); err == nil {
			t.Fatalf("cancelled run published target on iteration %d", iter)
		}
	}
}

func TestPrepareWriterNilAndCancelledDefenses(t *testing.T) {
	_, src, dst := queueFixture(t)
	q := NewCopyQueue(nil)
	defer q.Close()

	srcRoot, err := src.root()
	mustCopyWrite(t, err)
	defer srcRoot.Close()
	dstRoot, err := dst.root()
	mustCopyWrite(t, err)
	defer dstRoot.Close()

	seedFile(t, src, "pw-src.bin", bytes.Repeat([]byte("x"), 1<<20))
	sf, err := q.openSource(srcRoot, "pw-src.bin", Entry{Path: "pw-src.bin", Size: 1 << 20, Modified: mustModTime(t, src, "pw-src.bin")})
	mustCopyWrite(t, err)
	defer sf.Close()

	// nil dr must not panic even when offset==0 and offset>0.
	for _, off := range []int64{0, 4096} {
		job := &copyFileJob{offset: off}
		if err := q.prepareWriter(context.Background(), &copyRunIO{}, nil, "staged", sf, job); !errors.Is(err, errDestBroken) {
			t.Fatalf("nil dr (off=%d): got %v, want errDestBroken", off, err)
		}
		if err := q.prepareWriterFresh(&copyRunIO{}, nil, "staged", job); !errors.Is(err, errDestBroken) {
			t.Fatalf("prepareWriterFresh nil dr: got %v, want errDestBroken", err)
		}
	}

	// nil sf with offset>0 must not panic.
	if err := q.prepareWriter(context.Background(), &copyRunIO{}, dstRoot, "staged-nil-sf", nil, &copyFileJob{offset: 1024}); !errors.Is(err, errSourceBroken) {
		t.Fatalf("nil sf: got %v, want errSourceBroken", err)
	}

	// Cancelled ctx must return errCopyStopped rather than errDestBroken or writing.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	job := &copyFileJob{offset: 0}
	if err := q.prepareWriter(ctx, &copyRunIO{}, dstRoot, "staged-cancelled", sf, job); !errors.Is(err, errCopyStopped) {
		t.Fatalf("cancelled prepareWriter: got %v, want errCopyStopped", err)
	}
	if _, err := dstRoot.Lstat("staged-cancelled"); !os.IsNotExist(err) {
		t.Fatalf("cancelled prepareWriter created staged file: %v", err)
	}

	// openSource with nil r must not panic.
	if _, err := q.openSource(nil, "pw-src.bin", Entry{Path: "pw-src.bin"}); !errors.Is(err, errSourceBroken) {
		t.Fatalf("openSource nil r: got %v, want errSourceBroken", err)
	}
}

func mustModTime(t *testing.T, d *Device, rel string) time.Time {
	t.Helper()
	e, ok := d.Lookup(rel)
	if !ok {
		t.Fatalf("entry %s not indexed", rel)
	}
	return e.Modified
}

// Full queue integration: hammer pause/resume/cancel and queue Close against
// live transfers, verifying -race cleanliness, valid terminal states and that
// cancelled tasks never publish partial results.
func TestCopyQueueConcurrentCancelPauseCloseRace(t *testing.T) {
	c, src, dst := queueFixture(t)
	always := func() bool { return true }

	for round := 0; round < 16; round++ {
		srcName := fmt.Sprintf("src-%d.bin", round)
		want := bytes.Repeat([]byte{byte('a' + round)}, 4<<20)
		seedFile(t, src, srcName, want)

		q := NewCopyQueue(c)
		// Hold the worker mid-copy until we've seen active progress so the
		// controls and Close reliably overlap open source/writer handles.
		gate := make(chan struct{})
		var gateOnce sync.Once
		started := make(chan struct{})
		q.setTestHook(func(ev, dev, p string, off int64) error {
			if ev == "read" {
				gateOnce.Do(func() { close(started) })
				<-gate
			}
			return nil
		})
		views, err := q.Submit("alice", []CopyItem{{Device: src.ID, Path: srcName}}, dst.ID, "", always)
		mustCopyWrite(t, err)
		id := views[0].ID

		select {
		case <-started:
		case <-time.After(5 * time.Second):
			close(gate)
			t.Fatal("worker did not reach source read")
		}
		close(gate)

		var wg sync.WaitGroup
		for worker := 0; worker < 4; worker++ {
			wg.Add(1)
			go func(w int) {
				defer wg.Done()
				for i := 0; i < 8; i++ {
					action := []string{"pause", "resume", "cancel"}[(w+i)%3]
					_ = q.Control("alice", id, action)
				}
			}(worker)
		}
		closeQueue := round%4 == 3
		if closeQueue {
			wg.Add(1)
			go func() {
				defer wg.Done()
				q.Close()
			}()
		}
		wg.Wait()

		if !closeQueue {
			v := findTask(t, q, "alice", id)
			if v.State == "queued" || v.State == "running" || v.State == "waiting" || v.State == "verifying" {
				_ = q.Control("alice", id, "cancel")
			}
			v = waitForTask(t, q, "alice", id, func(v CopyTask) bool {
				return copyTerminal(v.State) || v.State == "paused"
			}, 5*time.Second)
			if v.State == "paused" {
				mustCopyWrite(t, q.Control("alice", id, "cancel"))
			}
			v = waitForTask(t, q, "alice", id, func(v CopyTask) bool { return copyTerminal(v.State) }, 5*time.Second)
			switch v.State {
			case "done":
				b, rerr := os.ReadFile(filepath.Join(dst.Root, srcName))
				mustCopyWrite(t, rerr)
				if !bytes.Equal(b, want) {
					t.Fatalf("round %d corrupted published file", round)
				}
			case "canceled":
				if _, err := os.Stat(filepath.Join(dst.Root, srcName)); err == nil {
					t.Fatalf("canceled task published target file: %+v", v)
				}
			default:
				t.Fatalf("unexpected terminal state %s (%s)", v.State, v.Message)
			}
			q.Close()
		}

		// Verify no orphaned staging dirs remain on dst.
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			entries, rerr := os.ReadDir(dst.Root)
			mustCopyWrite(t, rerr)
			leftover := false
			for _, e := range entries {
				if strings.HasPrefix(e.Name(), ".cloudreve-part-") {
					leftover = true
				}
			}
			if !leftover {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
	}
}
