// Linux desktop-independent volume adapter. Runs as the owner of ordinary
// files, in a separate systemd sandbox, with no IP networking or Link secret.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"

	"github.com/pkg/sftp"
	"golang.org/x/sys/unix"
	di "isletdrive.local/core/pkg/deviceindex"
)

type config struct {
	Name, FSID string
	Roots      []string
	ReadOnly   bool
}

func ordinaryScope(p, home string) bool {
	if !filepath.IsAbs(p) || filepath.Clean(p) != p || p == "/" || !di.AllowedShareRoot(p) {
		return false
	}
	if p == home && filepath.Dir(home) == "/home" {
		return true
	}
	if filepath.Dir(p) != "/" {
		return false
	}
	switch strings.ToLower(p) {
	case "/home", "/homes", "/users", "/root", "/tmp", "/cdrom", "/lost+found", "/swap", "/efi", "/initrd.img.old", "/vmlinuz.old", "/selinux", "/sysroot", "/boot", "/bootmgr", "/docker", "/containers", "/kubernetes", "/system", "/bin.usr-is-merged", "/sbin.usr-is-merged", "/lib.usr-is-merged", "/lib64.usr-is-merged":
		return false
	}
	return true
}
func idFor(st unix.Statfs_t) string {
	return fmt.Sprintf("%x", uint64(uint32(st.Fsid.Val[0]))<<32|uint64(uint32(st.Fsid.Val[1])))
}
func stats(path, id string) (*sftp.StatVFS, error) {
	var fs unix.Statfs_t
	var info unix.Stat_t
	if unix.Statfs(path, &fs) != nil || id == "" || idFor(fs) != id || fs.Bsize <= 0 || fs.Blocks == 0 || fs.Bavail > fs.Blocks || unix.Stat(path, &info) != nil {
		return nil, di.ErrChanged
	}
	return &sftp.StatVFS{Frsize: uint64(fs.Bsize), Bsize: uint64(fs.Bsize), Blocks: fs.Blocks, Bavail: fs.Bavail, Bfree: fs.Bfree, Fsid: uint64(info.Dev)}, nil
}
func blockedMounts(roots []string) ([]string, error) {
	data, e := os.ReadFile("/proc/self/mountinfo")
	if e != nil {
		return nil, e
	}
	var blocked []string
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		dest, e := strconv.Unquote("\"" + strings.ReplaceAll(fields[4], "\"", "\\\"") + "\"")
		if e != nil {
			return nil, di.ErrDenied
		}
		for _, p := range roots {
			if strings.HasPrefix(dest, p+"/") {
				blocked = append(blocked, dest)
			}
			if dest == p && fields[3] != fields[4] {
				return nil, di.ErrDenied
			}
		}
	}
	sort.Strings(blocked)
	return blocked, nil
}

// Pin each visible path to the same mount, inode and ownership domain as
// the approved root, including after a hot-plug or a new bind mount.
func scopeGuard(root string) (func(string, os.FileInfo) bool, error) {
	var base unix.Statx_t
	const mask = unix.STATX_BASIC_STATS | unix.STATX_MNT_ID
	if unix.Statx(unix.AT_FDCWD, root, unix.AT_SYMLINK_NOFOLLOW, mask, &base) != nil || base.Mask&unix.STATX_MNT_ID == 0 {
		return nil, di.ErrChanged
	}
	owner := uint32(os.Getuid())
	return func(rel string, st os.FileInfo) bool {
		info, ok := st.Sys().(*syscall.Stat_t)
		if !ok || info.Uid != 0 && info.Uid != owner {
			return true
		}
		var entry unix.Statx_t
		if unix.Statx(unix.AT_FDCWD, filepath.Join(root, filepath.FromSlash(rel)), unix.AT_SYMLINK_NOFOLLOW, mask, &entry) != nil {
			return true
		}
		return entry.Mnt_id != base.Mnt_id || entry.Ino != info.Ino || entry.Uid != info.Uid || entry.Dev_major != base.Dev_major || entry.Dev_minor != base.Dev_minor || rel == "." && entry.Ino != base.Ino
	}, nil
}

func inventory(cfg config, home string) ([]di.ManagedRoot, error) {
	if len(cfg.Roots) < 1 || len(cfg.Roots) > 16 || cfg.Name == "" || len(cfg.Name) > 80 {
		return nil, di.ErrPath
	}
	actual, e := stats("/", cfg.FSID)
	if e != nil {
		return nil, e
	}
	paths := map[string]string{}
	guards := map[string]func(string, os.FileInfo) bool{}
	pool := di.ManagedDisk{LocalPool: di.LocalPool{Name: cfg.Name, Path: "/", Available: true, Total: actual.Frsize * actual.Blocks, Free: actual.Frsize * actual.Bavail}, System: true}
	raw, _ := json.Marshal(cfg)
	identity := sha256.Sum256(raw)
	pool.ID = fmt.Sprintf("disk-%x", identity[:16])
	canWrite := map[string]bool{}
	for _, p := range cfg.Roots {
		if !ordinaryScope(p, home) || paths[p] != "" {
			return nil, di.ErrDenied
		}
		st, e := os.Lstat(p)
		if e != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
			return nil, di.ErrChanged
		}
		if user, ok := st.Sys().(*syscall.Stat_t); !ok || user.Uid != 0 && user.Uid != uint32(os.Getuid()) {
			return nil, di.ErrDenied
		}
		orig, e := filepath.EvalSymlinks(p)
		if e != nil || orig != p {
			return nil, di.ErrChanged
		}
		check, e := stats(p, cfg.FSID)
		if e != nil || check.Fsid != actual.Fsid {
			return nil, di.ErrChanged
		}
		if unix.Access(p, unix.R_OK|unix.X_OK) != nil {
			return nil, di.ErrDenied
		}
		if !cfg.ReadOnly && unix.Access(p, unix.W_OK|unix.X_OK) == nil {
			pool.CanWrite = true
			canWrite[p] = true
		}
		guard, e := scopeGuard(p)
		if e != nil || guard(".", st) {
			return nil, di.ErrChanged
		}
		guards[p] = guard
		paths[p] = p
		pool.Roots = append(pool.Roots, p)
	}
	blocked, e := blockedMounts(pool.Roots)
	if e != nil {
		return nil, e
	}
	sort.Strings(pool.Roots)
	// Keep the original ID and root order. Never grant a read-only subtree
	// write access just because a different directory is writable.
	for _, p := range pool.Roots {
		if canWrite[p] {
			pool.Limits += "w"
		} else {
			pool.Limits += "r"
		}
	}
	return []di.ManagedRoot{{Disk: pool, Paths: paths, Guards: guards, Protected: blocked, Stats: func() (*sftp.StatVFS, error) {
		return stats("/", cfg.FSID)
	}}}, nil
}
func loadConfig(file string) (config, error) {
	var cfg config
	info, e := os.Lstat(file)
	if e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 || info.Size() > 4096 {
		return cfg, di.ErrDenied
	}
	if owner, ok := info.Sys().(*syscall.Stat_t); !ok || owner.Uid != 0 {
		return cfg, di.ErrDenied
	}
	raw, e := os.ReadFile(file)
	if e != nil {
		return cfg, e
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&cfg) != nil || dec.Decode(&struct{}{}) != io.EOF {
		return cfg, di.ErrPath
	}
	return cfg, nil
}
func run() error {
	if os.Geteuid() == 0 || len(os.Args) < 2 || len(os.Args) > 3 {
		return di.ErrDenied
	}
	owner, e := user.Current()
	if e != nil {
		return e
	}
	cfg, e := loadConfig(os.Args[1])
	if e != nil {
		return e
	}
	discover := func() ([]di.ManagedRoot, error) { return inventory(cfg, owner.HomeDir) }
	if len(os.Args) == 3 && os.Args[2] == "check" {
		roots, e := discover()
		if e != nil {
			return e
		}
		pool := roots[0].Disk
		fmt.Printf("Valid system volume. Scopes %d. Capacity %.1f GiB, available %.1f GiB, writable supported %v. No shares opened.\n", len(pool.Roots), float64(pool.Total)/(1<<30), float64(pool.Free)/(1<<30), pool.CanWrite)
		return nil
	}
	if len(os.Args) != 2 || os.Getenv("LISTEN_FDS") != "1" || os.Getenv("LISTEN_PID") != fmt.Sprint(os.Getpid()) {
		return errors.New("expected systemd socket")
	}
	f := os.NewFile(3, "local")
	l, e := net.FileListener(f)
	f.Close()
	if e != nil {
		return e
	}
	defer l.Close()
	return di.ServeManagedStorage(l, discover)
}
func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, "Volume adapter:", e)
		os.Exit(1)
	}
}
