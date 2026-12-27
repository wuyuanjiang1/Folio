package deviceindex

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Legacy WatchChanges must not attach recursive inotify listeners or trigger
// a recursive refresh on every unrelated filesystem event.
func TestLegacyWatchChangesIsOnDemand(t *testing.T) {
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
	dev := cat.Devices[0]
	waitLink(t, func() bool { return dev.Info().Online })
	must(t, os.WriteFile(filepath.Join(dir, "new"), []byte("one"), 0600))
	time.Sleep(2 * time.Second)
	if _, ok := dev.Lookup("sub/new"); ok {
		t.Fatal("legacy watcher walked an unrequested subdirectory")
	}
	dev.Browse(ctx, "sub", "")
	if _, ok := dev.Lookup("sub/new"); !ok {
		t.Fatal("user browse failed to refresh directory")
	}
}
