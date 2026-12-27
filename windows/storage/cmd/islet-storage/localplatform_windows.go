package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// localDirAttrsOK rejects Windows Hidden/System/Reparse attributes on any
// directory component below the volume root.
func (m *manager) enableLocalDesktopForTest() {}

func (m *manager) isDesktopSession() bool { return true }

// openNoFollow opens an existing file with FILE_FLAG_OPEN_REPARSE_POINT so
// symlinks/junctions are not followed.
func openNoFollow(path string) (*os.File, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, errors.New("暂存路径无效。")
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ|windows.GENERIC_WRITE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, errors.New("暂存文件不可安全打开。")
	}
	return os.NewFile(uintptr(h), path), nil
}

func localDirAttrsOK(clean string) bool {
	vol := filepath.VolumeName(clean)
	rel := strings.Trim(strings.TrimPrefix(clean, vol), "\\/")
	if rel == "" {
		return false
	}
	cur := vol + "\\"
	for _, part := range strings.Split(rel, "\\") {
		cur = filepath.Join(cur, part)
		st, err := os.Lstat(cur)
		if err != nil {
			return false
		}
		info, ok := st.Sys().(*windows.Win32FileAttributeData)
		if ok && info.FileAttributes&(windows.FILE_ATTRIBUTE_SYSTEM|windows.FILE_ATTRIBUTE_HIDDEN|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
			return false
		}
	}
	return true
}
