package deviceindex

import (
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Guards are applied independently by the storage provider and the catalog.
// Only use slash-separated paths relative to the selected root or device.
func blockedName(s string) bool {
	s = strings.ToLower(strings.TrimRight(s, " ."))
	switch s {
	case "system volume information", "$recycle.bin", "recycler", "$extend", "$mft", "$mftmirr", "$logfile", "$bitmap", "$secure", "$upcase", "$badclus", "$boot", "$attrdef",
		"$winreagent", "$windows.~bt", "$windows.~ws", "$getcurrent", "$sysreset", "$windows.~ls",
		"desktop.ini", "thumbs.db", "ehthumbs.db", "autorun.inf", "boot.ini", "bootmgr", "bootmgr.efi", "bootnxt", "bootsect.bak", "ntldr", "ntdetect.com", "io.sys", "msdos.sys", "hiberfil.sys", "pagefile.sys", "swapfile.sys", "dumpstack.log", "dumpstack.log.tmp", "memory.dmp", "config.msi", "documents and settings",
		"appdata", "application data", "local settings", "winsxs", "system32", "syswow64", "windowsapps", "wpsystem", "msocache", "system.sav", "programdata",
		"authorized_keys", "authorized_keys2", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ed25519_sk", "id_ecdsa_sk", "login.keychain-db", "system.keychain", "shadow", "gshadow", "sudoers",
		"lost+found", "#recycle", "#snapshot", "@eadir", "@appstore", "@appdata", "@database", "@docker", "@iscsi", "@system", "@tmp", "@appconf", "@apptemp", "@apphome", "@appshare", "@synologydrive", "@synoconfig", "@download", "@sharebin", "@sharesnap", "@snapshot", "@recycle", "@recyclebin", "@cache", "@config", "@plugins",
		"cloudreve-link-agent", "cloudreve-storage.exe", "cloudreve-desktop.exe", "cloudreve-storage":
		return true
	}
	for _, p := range []string{"ntuser.dat", "ntuser.ini", "ntuser.pol", "usrclass.dat", "ssh_host_", "$windows.~", "$winreagent"} {
		if strings.HasPrefix(s, p) {
			return true
		}
	}
	if strings.HasSuffix(s, ".sys") || strings.HasSuffix(s, ".efi") || strings.HasSuffix(s, ".keychain-db") {
		return true
	}
	stem, _, _ := strings.Cut(s, ".")
	stem = strings.TrimRight(stem, " ")
	switch stem {
	case "con", "prn", "aux", "nul", "conin$", "conout$", "clock$":
		return true
	}
	if len(stem) > 3 && (strings.HasPrefix(stem, "com") || strings.HasPrefix(stem, "lpt")) &&
		len([]rune(stem[3:])) == 1 && strings.Contains("0123456789¹²³", stem[3:]) {
		return true
	}
	// Keep DOS short names out of both native Windows and remote catalogs.
	if i := strings.LastIndexByte(stem, '~'); i > 0 && i < 8 && len(stem) <= 8 && i+1 < len(stem) && strings.Trim(stem[i+1:], "0123456789") == "" {
		return true
	}
	return false
}
func rootSystemName(s string) bool {
	switch s {
	case "windows", "windows.old", "winnt", "program files", "program files (x86)", "program files (arm)", "$windows.~bt", "recovery", "perflogs", "boot", "efi", "msdownld.tmp", "system", "applications", "library", "cores", "private", "mach_kernel", "network",
		"etc", "usr", "dev", "proc", "sys", "root", "run", "sbin", "bin", "lib", "lib32", "lib64", "libx32", "var", "opt", "snap", "vmlinuz", "initrd.img", "initrd":
		return true
	}
	return false
}
func volumeLabel(s string) bool {
	return len(s) == 1 && s[0] >= 'a' && s[0] <= 'z' || s == "macintosh hd" || s == "macintosh hd - data" || s == "system disk" || s == "系统盘" || s == "linux" || s == "linux root" || s == "rootfs"
}
func blockedLocation(rel string) bool {
	if rel == "" || rel == "." {
		return false
	}
	pieces := strings.Split(strings.ToLower(rel), "/")
	for i, s := range pieces {
		if (i == 0 || i == 1 && volumeLabel(pieces[0])) && rootSystemName(s) {
			return true
		}
		if (s == "users" || s == "home") && len(pieces) > i+2 {
			switch pieces[i+2] {
			case "library", "appdata", "application data", "local settings", "start menu", "启动", "sendto", "recent", "templates", "nethood", "printhood", "cookies":
				return true
			}
		}
		if s == "users" && len(pieces) > i+1 {
			switch pieces[i+1] {
			case "default", "all users", "default user", "defaultuser0", "defaultapppool", "wdagutilityaccount":
				return true
			}
		}
		if (s == "start menu" || s == "开始菜单") && i+2 < len(pieces) && (pieces[i+2] == "startup" || pieces[i+2] == "启动") {
			return true
		}
		if s == "microsoft" && i+2 < len(pieces) && pieces[i+1] == "windows" && pieces[i+2] == "start menu" {
			return true
		}
		if s == "launchagents" || s == "launchdaemons" {
			return true
		}
	}
	return false
}

// Account containers can be traversed but may not be renamed, moved, or recycled.
func protectedContainer(p string) bool {
	parts := strings.Split(strings.ToLower(p), "/")
	if len(parts) > 1 && volumeLabel(parts[0]) {
		parts = parts[1:]
	}
	return len(parts) <= 2 && (parts[0] == "users" || parts[0] == "home")
}

// AllowedShareRoot checks a local, canonical root before selection AND on reconnect.
// Choosing the filesystem root is permitted: its protected children remain hidden.
func AllowedShareRoot(root string) bool {
	if !filepath.IsAbs(root) {
		return false
	}
	p := filepath.Clean(root)
	volume := filepath.VolumeName(p)
	if filepath.Separator == '\\' && (len(volume) != 2 || volume[1] != ':') {
		return false
	}
	part := strings.TrimPrefix(filepath.ToSlash(strings.TrimPrefix(p, volume)), "/")
	if part == "" {
		return true // Windows marks some drive roots Hidden | System.
	}
	if !valid(part) {
		return false
	}
	// A manually selected subdirectory must not bypass native attributes or
	// a protected ancestor. A destination file may not have been created yet.
	cur := volume + string(filepath.Separator)
	for _, component := range strings.Split(part, "/") {
		cur = filepath.Join(cur, component)
		st, err := os.Lstat(cur)
		if err != nil {
			return os.IsNotExist(err)
		}
		if unsafeEntry(st) {
			return false
		}
	}
	return true
}
func allowedSFTPRoot(base string) bool {
	p := strings.TrimPrefix(base, "/")
	if len(p) >= 2 && p[1] == ':' && (len(p) == 2 || p[2] == '/') {
		p = strings.TrimPrefix(p[2:], "/")
	}
	return p == "" || valid(p)
}

// Viewer paths include one leading display-only device name.
func ViewerPathAllowed(name string) bool {
	name = strings.TrimPrefix(name, "/")
	if name == "" {
		return true
	}
	first, rest, _ := strings.Cut(name, "/")
	if !fs.ValidPath(name) || first == "." || strings.ContainsAny(first, "\\:\x00") || strings.HasPrefix(first, ".") {
		return false
	}
	return rest == "" || valid(rest)
}
func visibleEntry(rel string, st os.FileInfo) bool {
	return valid(rel) && !unsafeEntry(st)
}
func unsafeEntry(st os.FileInfo) bool {
	return st == nil || !st.IsDir() && !st.Mode().IsRegular() || nativeProtected(st)
}
func permittedInternal(p string) bool {
	if p == "." {
		return true
	}
	if p == "" || strings.HasPrefix(p, "/") {
		return false
	}
	name, e := sharedPath(p)
	return e == nil && name == p
}

// Inspect the entire subtree before a directory is moved, including before a
// move to the private recycle area. A protected descendant cannot travel via
// an otherwise harmless parent. No file contents are read by this check.
func guardRelocation(r *storage, from, to string) error {
	if !permittedInternal(from) || !permittedInternal(to) || protectedContainer(from) || protectedContainer(to) {
		return ErrDenied
	}
	st, err := inspect(r, from)
	if err != nil {
		return err
	}
	if !st.IsDir() {
		return nil
	}
	// Current native agents perform this check locally before the final
	// atomic rename. Also guard direct SFTP sources and older providers.
	todo := []string{""}
	for len(todo) != 0 {
		sub := todo[len(todo)-1]
		todo = todo[:len(todo)-1]
		file, err := folder(r, path.Join(from, sub))
		if err != nil {
			return err
		}
		list, err := file.ReadDir(-1)
		file.Close()
		if err != nil {
			return err
		}
		for _, e := range list {
			if !safe(e.Name()) {
				return ErrDenied
			}
			rel := path.Join(sub, e.Name())
			if !permittedInternal(path.Join(from, rel)) || !permittedInternal(path.Join(to, rel)) {
				return ErrDenied
			}
			info, err := e.Info()
			if err != nil || unsafeEntry(info) || r.deny != nil && r.deny(path.Join(from, rel), info) {
				return ErrDenied
			}
			if r.capture != nil {
				r.capture.record(rel, info)
			}
			if info.IsDir() {
				todo = append(todo, rel)
			}
		}
	}
	return nil
}
