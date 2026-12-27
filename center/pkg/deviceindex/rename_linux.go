package deviceindex

import (
	"golang.org/x/sys/unix"
	"os"
)

// Use pinned parent directories, never replace a concurrently created target.
func noReplace(old *os.File, from string, newDir *os.File, to string) error {
	return unix.Renameat2(int(old.Fd()), from, int(newDir.Fd()), to, unix.RENAME_NOREPLACE)
}
