package deviceindex

import (
	"os"
	"syscall"

	"golang.org/x/sys/windows"
)

func nativeProtected(st os.FileInfo) bool {
	info, ok := st.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		return false
	}
	const blocked = windows.FILE_ATTRIBUTE_SYSTEM | windows.FILE_ATTRIBUTE_HIDDEN | windows.FILE_ATTRIBUTE_REPARSE_POINT
	return info.FileAttributes&blocked != 0
}
func unsafeOpenFile(f *os.File) bool {
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info) != nil {
		return true
	}
	return info.NumberOfLinks != 1 || info.FileAttributes&(windows.FILE_ATTRIBUTE_SYSTEM|windows.FILE_ATTRIBUTE_HIDDEN|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0
}
