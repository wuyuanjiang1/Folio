package deviceindex

import (
	"bytes"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// The source changes away from the narrow probe at the old resume offset.
// Size and mtime still match; the destination must not contain a hybrid.
func TestCopyQueueResumeWithUnchangedMetadata(t *testing.T) {
	c, src, dst := queueFixture(t)
	const filename = "data.bin"
	data := bytes.Repeat([]byte{7}, 4<<20)
	seedFile(t, src, filename, data)
	p := filepath.Join(src.Root, filename)
	st, err := os.Stat(p)
	mustCopyWrite(t, err)
	q := NewCopyQueue(c)
	defer q.Close()
	reached, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()
	q.setTestHook(func(event, devID, p string, off int64) error {
		if event == "read" && p == filename && off >= 1<<20 {
			once.Do(func() { close(reached); <-release })
		}
		return nil
	})
	views, err := q.Submit("owner", []CopyItem{{Device: src.ID, Path: filename}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	id := views[0].ID
	select {
	case <-reached:
	case <-time.After(5 * time.Second):
		t.Fatal("missing checkpoint")
	}
	mustCopyWrite(t, q.Control("owner", id, "pause"))
	unblock()
	waitForTask(t, q, "owner", id, func(v CopyTask) bool {
		q.mu.Lock()
		defer q.mu.Unlock()
		return v.State == "paused" && !q.tasks[id].running
	}, 5*time.Second)
	q.setTestHook(nil)
	data[0], data[len(data)-1] = 19, 28
	mustCopyWrite(t, os.WriteFile(p, data, 0600))
	mustCopyWrite(t, os.Chtimes(p, st.ModTime(), st.ModTime()))
	mustCopyWrite(t, q.Control("owner", id, "resume"))
	expectIntegrityFailure(t, q, id, filepath.Join(dst.Root, filename))
}

// A folder cannot be published just because earlier entries passed once.
func TestCopyQueueRechecksCompletedFolderFiles(t *testing.T) {
	c, src, dst := queueFixture(t)
	seedFile(t, src, "folder/a.txt", []byte("before"))
	seedFile(t, src, "folder/b.txt", []byte("untouched"))
	p := filepath.Join(src.Root, "folder", "a.txt")
	st, err := os.Stat(p)
	mustCopyWrite(t, err)
	q := NewCopyQueue(c)
	defer q.Close()
	changed := make(chan struct{})
	q.setTestHook(func(event, devID, pth string, off int64) error {
		if event == "before-publish" {
			if err := os.WriteFile(p, []byte("change"), 0600); err != nil {
				return err
			}
			if err := os.Chtimes(p, st.ModTime(), st.ModTime()); err != nil {
				return err
			}
			close(changed)
		}
		return nil
	})
	views, err := q.Submit("owner", []CopyItem{{Device: src.ID, Path: "folder"}}, dst.ID, "", func() bool { return true })
	mustCopyWrite(t, err)
	expectIntegrityFailure(t, q, views[0].ID, filepath.Join(dst.Root, "folder"))
	select {
	case <-changed:
	default:
		t.Fatal("copy failed before the source changed")
	}
}

func expectIntegrityFailure(t *testing.T, q *CopyQueue, id, dest string) {
	t.Helper()
	v := waitForTask(t, q, "owner", id, func(v CopyTask) bool { return v.State == "failed" || v.State == "done" }, 8*time.Second)
	if v.State != "failed" {
		t.Fatalf("unexpected publish: %+v", v)
	}
	if _, err := os.Lstat(dest); !os.IsNotExist(err) {
		t.Fatalf("destination exists or cannot be checked: %v", err)
	}
}
