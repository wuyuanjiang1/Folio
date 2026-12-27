package main

import (
	"crypto/sha256"
	"fmt"

	"golang.org/x/sys/windows"
	"os"

	"path/filepath"
	"strings"
)

func exclusions() []string {
	paths := []string{os.Getenv("WINDIR"), os.Getenv("ProgramData"), os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA"), os.Getenv("APPDATA")}
	if home, e := os.UserHomeDir(); e == nil {
		paths = append(paths, filepath.Join(home, "AppData"))
	}
	for _, n := range []string{"Recovery", "PerfLogs", "Boot", "EFI", "bootmgr", "BOOTNXT", "pagefile.sys", "swapfile.sys", "hiberfil.sys", "DumpStack.log.tmp", "Config.Msi", "Windows.old", "System Volume Information", "$Recycle.Bin", "$WinREAgent", "$WINDOWS.~BT", "$WINDOWS.~WS"} {
		paths = append(paths, filepath.Join(os.Getenv("SystemDrive")+"\\", n))
	}
	return paths
}
func systemDisk(p string) bool {
	return filepath.Dir(p) == p && strings.EqualFold(filepath.VolumeName(p), os.Getenv("SystemDrive"))
}
func identify(p string) (string, bool) {
	root := filepath.VolumeName(p) + "\\"
	b, e := windows.UTF16PtrFromString(root)
	if e != nil {
		return "", false
	}
	k := windows.GetDriveType(b)
	if k != windows.DRIVE_FIXED && k != windows.DRIVE_REMOVABLE {
		return "", false
	}
	var name [100]uint16
	var fsname [96]uint16
	var serial uint32
	if windows.GetVolumeNameForVolumeMountPoint(b, &name[0], 100) != nil || windows.GetVolumeInformation(b, nil, 0, &serial, nil, nil, &fsname[0], uint32(len(fsname))) != nil || strings.Contains(strings.ToUpper(windows.UTF16ToString(fsname[:])), "CLOUDREVE") || strings.Contains(strings.ToUpper(windows.UTF16ToString(fsname[:])), "ISLETDRIVE") {
		return "", false
	}
	f, err := os.Stat(p)
	if err != nil || !f.IsDir() {
		return "", false
	}
	return fmt.Sprintf("%s-%x", windows.UTF16ToString(name[:]), serial), true
}
func disks() []disk {
	var ds []disk
	for letter := 'A'; letter <= 'Z'; letter++ {
		p := string(letter) + ":\\"
		b, _ := windows.UTF16PtrFromString(p)
		id, ok := identify(p)
		if !ok {
			continue
		}
		d := disk{Path: p, Identity: id, Label: string(letter), Kind: "drive", System: systemDisk(p)}
		if windows.GetDriveType(b) == windows.DRIVE_REMOVABLE {
			d.Kind = "usb"
		}
		windows.GetDiskFreeSpaceEx(b, &d.Free, &d.Total, nil)
		ds = append(ds, d)
	}
	return ds
}

// Only one storage worker may serve this profile, even during a host restart.
func singleton(dir string) bool {
	name, _ := windows.UTF16PtrFromString(fmt.Sprintf("Local\\IsletDrive-%x", sha256.Sum256([]byte(strings.ToLower(dir)))))
	_, err := windows.CreateMutex(nil, false, name)
	return err == nil
}
