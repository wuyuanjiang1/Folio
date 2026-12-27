//go:build linux || darwin

package deviceindex

import (
	"os"
	"syscall"
)

func nativeProtected(st os.FileInfo) bool {
	if info, ok := st.Sys().(*syscall.Stat_t); ok && st.Mode().IsRegular() {
		return info.Nlink != 1
	}
	return false
}
func unsafeOpenFile(f *os.File) bool {
	info, e := f.Stat()
	return e != nil || unsafeEntry(info)
}
