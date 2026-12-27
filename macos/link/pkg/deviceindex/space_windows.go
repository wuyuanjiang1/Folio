package deviceindex

import (
	"github.com/pkg/sftp"
	"golang.org/x/sys/windows"
	"hash/fnv"
	"strings"
)

func diskStats(p string) (*sftp.StatVFS, error) {
	dir, err := windows.UTF16PtrFromString(strings.TrimRight(p, "\\/") + "\\")
	if err != nil {
		return nil, err
	}
	var available, total, free uint64
	if err = windows.GetDiskFreeSpaceEx(dir, &available, &total, &free); err != nil {
		return nil, err
	}
	var mount [32768]uint16
	if err = windows.GetVolumePathName(dir, &mount[0], uint32(len(mount))); err != nil {
		return nil, err
	}
	h := fnv.New64a()
	h.Write([]byte(strings.ToUpper(windows.UTF16ToString(mount[:]))))
	return &sftp.StatVFS{Frsize: 1, Bsize: 4096, Blocks: total, Bavail: available, Bfree: free, Fsid: h.Sum64()}, nil
}
