//go:build darwin || linux

package deviceindex

import (
	"github.com/pkg/sftp"
	"golang.org/x/sys/unix"
)

func diskStats(p string) (*sftp.StatVFS, error) {
	var st unix.Statfs_t
	var info unix.Stat_t
	if err := unix.Statfs(p, &st); err != nil {
		return nil, err
	}
	if err := unix.Stat(p, &info); err != nil {
		return nil, err
	}
	return &sftp.StatVFS{Frsize: uint64(st.Bsize), Bsize: uint64(st.Bsize), Blocks: uint64(st.Blocks), Bavail: uint64(st.Bavail), Bfree: uint64(st.Bfree), Fsid: uint64(info.Dev)}, nil
}
