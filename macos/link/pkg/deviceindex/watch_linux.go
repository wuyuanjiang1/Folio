package deviceindex

import (
	"context"
	"golang.org/x/sys/unix"
	"path/filepath"
	"time"
)

// Registration failures (including the per-user inotify limit) cause
// a fallback to scheduled scans. No event is used to delete an entry.
func watch(ctx context.Context, d *Device, interval time.Duration) bool {
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		return false
	}
	defer unix.Close(fd)
	const mask = unix.IN_ONLYDIR | unix.IN_DONT_FOLLOW | unix.IN_CREATE | unix.IN_CLOSE_WRITE | unix.IN_ATTRIB | unix.IN_MOVED_TO | unix.IN_MOVED_FROM | unix.IN_DELETE | unix.IN_DELETE_SELF | unix.IN_MOVE_SELF
	if _, err = unix.InotifyAddWatch(fd, d.Root, mask); err != nil {
		return false
	}
	d.mu.RLock()
	s := d.data
	d.mu.RUnlock()
	count := 1
	for _, e := range s.Entries {
		if !e.Dir {
			continue
		}
		if count >= 4096 || ctx.Err() != nil {
			return false
		}
		if _, err = unix.InotifyAddWatch(fd, filepath.Join(d.Root, e.Path), mask); err != nil {
			return false
		}
		count++
	}
	events := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	deadline := time.Now().Add(interval)
	for ctx.Err() == nil && time.Now().Before(deadline) {
		n, err := unix.Poll(events, 500)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return false
		}
		if n > 0 {
			// Coalesce a burst of edits. Polling still catches changes made
			// during a scan, mount changes and non-local filesystem updates.
			select {
			case <-ctx.Done():
			case <-time.After(1200 * time.Millisecond):
			}
			return true
		}
	}
	return true
}
