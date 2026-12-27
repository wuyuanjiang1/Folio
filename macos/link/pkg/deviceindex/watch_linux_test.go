package deviceindex

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWatchNestedDirectory(t *testing.T) {
	c, d := fixture(t)
	c.Devices[0].WatchChanges = true
	c.IntervalSeconds = 300
	dir := filepath.Join(d.Root, "sub")
	must(t, os.Mkdir(dir, 0700))
	cat, err := New(c)
	must(t, err)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cat.Start(ctx)
	// Retry the write until inotify is attached; 300 s polling cannot
	// produce a false positive within this test's deadline.
	dev := cat.Devices[0]
	deadline := time.Now().Add(12 * time.Second)
	for !dev.Info().Online && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	for time.Now().Before(deadline) {
		must(t, os.WriteFile(filepath.Join(dir, "new"), []byte("one"), 0600))
		time.Sleep(2 * time.Second)
		if _, ok := dev.Lookup("sub/new"); ok {
			return
		}
	}
	t.Fatal("inotify did not trigger an early scan")
}
