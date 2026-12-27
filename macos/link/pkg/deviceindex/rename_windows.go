package deviceindex

import (
	"golang.org/x/sys/windows"
	"os"
	"unsafe"
)

// FILE_RENAME_INFORMATION with ReplaceIfExists=FALSE. Both paths are one
// component relative to opened parent directories, including during restore.
func noReplace(old *os.File, from string, newDir *os.File, to string) error {
	n, err := windows.NewNTUnicodeString(from)
	if err != nil {
		return err
	}
	oa := windows.OBJECT_ATTRIBUTES{RootDirectory: windows.Handle(old.Fd()), ObjectName: n, Attributes: windows.OBJ_CASE_INSENSITIVE}
	oa.Length = uint32(unsafe.Sizeof(oa))
	var h windows.Handle
	var ios windows.IO_STATUS_BLOCK
	var alloc int64
	err = windows.NtCreateFile(&h, windows.DELETE|windows.SYNCHRONIZE, &oa, &ios, &alloc, 0,
		windows.FILE_SHARE_DELETE|windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, windows.FILE_OPEN,
		windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	name, err := windows.UTF16FromString(to)
	if err != nil {
		return err
	}
	var info struct {
		Replace uint32
		Root    windows.Handle
		Length  uint32
		Name    [512]uint16
	}
	if len(name) > len(info.Name) {
		return os.ErrInvalid
	}
	info.Root = windows.Handle(newDir.Fd())
	info.Length = uint32(len(name)-1) * 2
	copy(info.Name[:], name)
	return windows.NtSetInformationFile(h, &ios, (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Offsetof(info.Name))+info.Length, windows.FileRenameInformation)
}
