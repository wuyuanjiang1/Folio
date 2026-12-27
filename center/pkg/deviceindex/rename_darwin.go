package deviceindex

import (
	"golang.org/x/sys/unix"
	"os"
)

func noReplace(old *os.File, from string, newDir *os.File, to string) error {
	return unix.RenameatxNp(int(old.Fd()), from, int(newDir.Fd()), to, unix.RENAME_EXCL)
}
