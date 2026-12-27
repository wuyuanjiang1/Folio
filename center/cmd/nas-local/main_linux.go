package main

import (
	"encoding/json"
	"fmt"
	"golang.org/x/sys/unix"
	di "isletdrive.local/core/pkg/deviceindex"
	"net"
	"os"
	"path/filepath"
	"strings"
)

func validate(r di.LocalRoot, root *os.Root) (bool, error) {
	f, e := root.Open(".")
	if e != nil {
		return false, e
	}
	defer f.Close()
	var st unix.Statfs_t
	if e = unix.Fstatfs(int(f.Fd()), &st); e != nil {
		return false, e
	}
	id := fmt.Sprintf("%x", uint64(uint32(st.Fsid.Val[0]))<<32|uint64(uint32(st.Fsid.Val[1])))
	if r.FSID == "" || id != r.FSID {
		return false, di.ErrChanged
	}
	// No nested mounts may turn another filesystem into a shared subdirectory.
	mounts, e := os.ReadFile("/proc/self/mountinfo")
	if e != nil {
		return false, e
	}
	for _, line := range strings.Split(string(mounts), "\n") {
		fields := strings.Fields(line)
		if len(fields) > 4 && strings.HasPrefix(fields[4], r.Path+"/") {
			return false, di.ErrDenied
		}
	}
	if unix.Faccessat(int(f.Fd()), ".", unix.R_OK|unix.X_OK, 0) != nil {
		return false, di.ErrDenied
	}
	return st.Flags&unix.ST_RDONLY == 0 && unix.Faccessat(int(f.Fd()), ".", unix.W_OK, 0) == nil, nil
}
func main() {
	if os.Getuid() == 0 || len(os.Args) != 2 {
		panic("requires unprivileged account and manifest")
	}
	raw, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}
	var roots []di.LocalRoot
	if json.Unmarshal(raw, &roots) != nil {
		panic("invalid NAS storage manifest")
	}
	for _, r := range roots {
		if filepath.Clean(r.Path) != r.Path || strings.ContainsAny(r.Path, " \t\n") || !strings.HasPrefix(r.ID, "local-") {
			panic("invalid root")
		}
	}
	if os.Getenv("LISTEN_FDS") != "1" || os.Getenv("LISTEN_PID") != fmt.Sprint(os.Getpid()) {
		panic("expected local systemd socket")
	}
	f := os.NewFile(3, "local")
	l, e := net.FileListener(f)
	f.Close()
	if e != nil {
		panic(e)
	}
	defer l.Close()
	if e = di.ServeNAS(l, roots, validate); e != nil {
		panic(e)
	}
}
