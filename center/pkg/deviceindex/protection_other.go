//go:build !linux && !darwin && !windows

package deviceindex

import "os"

func nativeProtected(os.FileInfo) bool { return false }
func unsafeOpenFile(f *os.File) bool {
	info, e := f.Stat()
	return e != nil || unsafeEntry(info)
}
