package main

import (
	"encoding/json"
	"encoding/xml"
	di "github.com/cloudreve/Cloudreve/v4/pkg/deviceindex"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func newExplorer(string, di.Link) explorerControl { return nil }
func exclusions() []string {
	paths := []string{"/System", "/Library", "/Applications", "/private", "/usr", "/bin", "/sbin", "/dev", "/cores", "/etc", "/var", "/tmp", "/opt", "/Network", "/home", "/mach_kernel", "/boot", "/automount"}
	if home, err := os.UserHomeDir(); err == nil {
		paths = append(paths, filepath.Join(home, "Library"), filepath.Join(home, "Applications"))
	}
	// Prevent moves of other home directories containing app or OS state.
	if users, err := os.ReadDir("/Users"); err == nil {
		for _, u := range users {
			if u.IsDir() {
				for _, sub := range []string{"Library", "Applications"} {
					paths = append(paths, filepath.Join("/Users", u.Name(), sub))
				}
			}
		}
	}
	return paths
}
func systemDisk(p string) bool { return filepath.Clean(p) == "/" }

// Mounted APFS service volumes can have arbitrary display names. Only ordinary
// volumes with no assigned role may be added from /Volumes. Fail closed.
func dataVolume(device string, raw []byte) bool {
	var inventory struct {
		Containers []struct {
			Volumes []struct {
				DeviceIdentifier string
				Roles            []string
			}
		}
	}
	if device == "" || json.Unmarshal(raw, &inventory) != nil {
		return false
	}
	for _, c := range inventory.Containers {
		for _, v := range c.Volumes {
			if v.DeviceIdentifier == device {
				return v.Roles != nil && (len(v.Roles) == 0 || (len(v.Roles) == 1 && strings.EqualFold(v.Roles[0], "None")))
			}
		}
	}
	return false
}
func isDataVolume(device string) bool {
	b, err := exec.Command("/usr/sbin/diskutil", "apfs", "list", "-plist").Output()
	if err != nil {
		return false
	}
	cmd := exec.Command("/usr/bin/plutil", "-convert", "json", "-o", "-", "-")
	cmd.Stdin = strings.NewReader(string(b))
	raw, err := cmd.Output()
	return err == nil && dataVolume(device, raw)
}
func identify(p string) (string, bool) {
	p = filepath.Clean(p)
	if !filepath.IsAbs(p) || strings.EqualFold(p, "/Volumes") {
		return "", false
	}
	for _, blocked := range exclusions() {
		if under(blocked, p) {
			return "", false
		}
	}
	st, err := os.Stat(p)
	if err != nil || !st.IsDir() {
		return "", false
	}
	var fs syscall.Statfs_t
	if syscall.Statfs(p, &fs) != nil || fs.Flags&0x1000 == 0 {
		return "", false
	}
	b, e := exec.Command("/usr/sbin/diskutil", "info", "-plist", mount(&fs)).Output()
	if e != nil {
		return "", false
	}
	cmd := exec.Command("/usr/bin/plutil", "-convert", "xml1", "-o", "-", "-")
	cmd.Stdin = strings.NewReader(string(b))
	out, e := cmd.Output()
	var doc struct {
		Dict struct {
			Items []struct {
				XMLName xml.Name
				Text    string `xml:",chardata"`
			} `xml:",any"`
		} `xml:"dict"`
	}
	if e != nil || xml.Unmarshal(out, &doc) != nil {
		return "", false
	}
	fields := map[string]string{}
	for i, x := range doc.Dict.Items {
		if i > 0 && doc.Dict.Items[i-1].XMLName.Local == "key" {
			fields[doc.Dict.Items[i-1].Text] = x.Text
		}
	}
	if under("/Volumes", p) {
		if !strings.HasPrefix(mount(&fs), "/Volumes/") {
			return "", false
		}
		if strings.EqualFold(fields["FilesystemType"], "apfs") || fields["APFSContainerReference"] != "" {
			if !isDataVolume(fields["DeviceIdentifier"]) {
				return "", false
			}
		} else if fields["FilesystemType"] == "" {
			return "", false
		}
	}
	for _, key := range []string{"VolumeUUID", "DiskUUID"} {
		if id := fields[key]; id != "" {
			return id, true
		}
	}
	return "", false
}
func mount(fs *syscall.Statfs_t) string {
	b := make([]byte, 0, 80)
	for _, c := range fs.Mntonname {
		if c == 0 {
			break
		}
		b = append(b, byte(c))
	}
	return string(b)
}
func disks() []disk {
	var ds []disk
	paths := []string{"/"}
	entries, _ := os.ReadDir("/Volumes")
	for _, e := range entries {
		if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
			paths = append(paths, filepath.Join("/Volumes", e.Name()))
		}
	}
	for _, p := range paths {
		var fs syscall.Statfs_t
		if syscall.Statfs(p, &fs) != nil || mount(&fs) != p {
			continue
		}
		id, ok := identify(p)
		if !ok {
			continue
		}
		label := filepath.Base(p)
		if p == "/" {
			label = "Macintosh HD"
		}
		ds = append(ds, disk{Path: p, Label: label, Kind: "drive", Identity: id, Free: fs.Bavail * uint64(fs.Bsize), Total: fs.Blocks * uint64(fs.Bsize), System: p == "/"})
	}
	return ds
}
func folderPicker() string {
	b, e := exec.Command("/usr/bin/osascript", "-e", "POSIX path of (choose folder)").Output()
	if e != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}
