package main

import (
	"golang.org/x/sys/unix"
	"testing"
)

func TestSystemScope(t *testing.T) {
	home := "/home/demo"
	for _, x := range []string{"/", "/home", "/home/other", "/home/other/Documents", "/home/demo/.ssh", "/home/demo/../../etc", "/etc", "/bin", "/lib", "/proc", "/root", "/sys", "/run", "/usr", "/var", "/opt", "/boot", "/dev", "/snap", "/tmp", "/cdrom", "/bin.usr-is-merged", "/lost+found", "/media/other", "/mnt/nested"} {
		if ordinaryScope(x, home) {
			t.Error("system or other user path", x)
		}
	}
	if !ordinaryScope(home, home) || !ordinaryScope("/srv", home) {
		t.Fatal("own data rejected")
	}
	var fs unix.Statfs_t
	if unix.Statfs("/", &fs) != nil {
		t.Fatal("stat")
	}
	if st, e := stats("/", idFor(fs)); e != nil || st.Blocks == 0 || st.Bavail > st.Blocks {
		t.Fatal("stats", e)
	}
	if _, e := stats("/", "wrong"); e == nil {
		t.Fatal("changed disk")
	}
}
