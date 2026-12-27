package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func (m *manager) enableLocalDesktopForTest() { m.localDesktopTest = true }

func (m *manager) isDesktopSession() bool { return m.localDesktopTest || m.desktop } // caller holds m.Lock via localPipeMode

// openNoFollow opens an existing regular file refusing symlinks via O_NOFOLLOW.
func openNoFollow(path string) (*os.File, error) {
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, errors.New("暂存文件不可安全打开。")
	}
	f := os.NewFile(uintptr(fd), path)
	if f == nil {
		_ = unix.Close(fd)
		return nil, errors.New("暂存文件不可安全打开。")
	}
	return f, nil
}

func localDirAttrsOK(clean string) bool {
	rel := strings.TrimPrefix(clean, "/")
	cur := "/"
	for _, part := range strings.Split(rel, "/") {
		if part == "" {
			continue
		}
		cur = filepath.Join(cur, part)
		st, err := os.Lstat(cur)
		if err != nil {
			return false
		}
		if sys, ok := st.Sys().(*syscall.Stat_t); ok && sys.Flags&0x8000 != 0 { // UF_HIDDEN
			return false
		}
	}
	return true
}
