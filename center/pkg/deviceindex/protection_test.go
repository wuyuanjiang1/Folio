package deviceindex

import (
	"context"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

// Default temp directories may be protected (Windows AppData or macOS /var).
// Keep test shares in the disposable worktree instead of weakening the guard.
func TestMain(m *testing.M) {
	if !AllowedShareRoot(os.TempDir()) {
		base, err := os.Getwd()
		if err != nil || !AllowedShareRoot(base) {
			panic("set TMP to an ordinary test directory outside protected paths")
		}
		tmp, err := os.MkdirTemp(base, "storage-tests-")
		if err != nil {
			panic(err)
		}
		os.Setenv("TMPDIR", tmp)
		os.Setenv("TMP", tmp)
		os.Setenv("TEMP", tmp)
		rc := m.Run()
		if err := os.Remove(tmp); err != nil && rc == 0 {
			panic(err)
		}
		os.Exit(rc)
	}
	os.Exit(m.Run())
}
func TestProtectedNames(t *testing.T) {
	denied := []string{"Windows/System32/config/SAM", "C/wInDoWs/win.ini", "D/PROGRAM FILES (x86)/app", "D/ProgramData/data", "Program Files/tool", "Windows.old/tmp.txt", "C/EFI/boot/kernel", "D/boot/BCD", "C/Recovery/WinRE", "D/$Recycle.Bin/photo", "C/$MFT", "D/System Volume Information/abc", "C/PROGRA~1/service", "C/Users/Public/AppData/secret", "C/Users/Mary/nTuSeR.DaT.LOG1", "C/Users/Mary/Start Menu/Programs/Startup/edit.cmd", "C/Users/Mary/.ssh/key", "home/demo/.config/test", "D/desktop.ini", "D/autorun.inf", "C/Users/Default/pic.jpg", "D/dir/driver.sys", "C/pagefile.sys", "C/Users/Mary/Downloads/file.txt:other", "C/ProgramData./test", "C/con.txt", "C/aux", "etc/passwd", "root/test", "var/lib/cloudreve-link/data", "usr/lib/libc", "dev/null", "proc/self/mem", "sys/kernel", "opt/cloudreve-link/go", "Macintosh HD/System/Library/Frameworks", "Macintosh HD/Users/u/Library/Keychains/login.keychain-db", "Macintosh HD/private/etc/hosts", "@eaDir/test", "lost+found/item", "photos/.cloudreve-disks.json", "@appstore/items", "dir/authorized_keys"}
	for _, p := range denied {
		if valid(p) || ViewerPathAllowed("/device/"+p) {
			t.Errorf("unexpectedly public: %s", p)
		}
		if _, e := sharedPath("/" + p); e == nil {
			t.Errorf("agent allowed %s", p)
		}
	}
	for _, p := range []string{"C", "D", "C/Users", "C/Users/Demo", "C/Users/Demo/Documents/报告 + #.pdf", "D/Windows 笔记.txt", "C/Users/Mary/Downloads/file.txt", "home/me/Music/test.wav", "文档/代码/bin/tool", "Macintosh HD/Users/mira/Desktop/Test.md", "NAS · vol1/正常资料/设备.txt"} {
		if !valid(p) || !ViewerPathAllowed("/Windows/"+p) {
			t.Errorf("ordinary path rejected: %s", p)
		}
	}
	for _, p := range []string{"/etc", "/etc/ssh", "/Windows/System32", "/C:/Windows", "/home/guest/.ssh", "/home/guest/.config/app", "/root", "/var/lib/cloudreve-link"} {
		if allowedSFTPRoot(p) {
			t.Error("SFTP root accepted", p)
		}
	}
	for _, p := range []string{"/data/files", "/home/guest/Downloads", "/C:/Users/work/Desktop", "/mnt/disk/资料"} {
		if !allowedSFTPRoot(p) {
			t.Error(p)
		}
	}
}
func TestGuardCacheAndMutations(t *testing.T) {
	c, d, other := writablePair(t)
	ctx := context.Background()
	for _, f := range []string{"C/Windows/System32/secret.txt", "C/Users/Ann/AppData/secret.txt", "C/Users/Ann/NTUSER.DAT", "C/Users/Ann/Documents/ok.txt", "mixed/.ssh/private-key", "mixed/note.txt", "project/driver.sys"} {
		must(t, os.MkdirAll(filepath.Dir(filepath.Join(d.Root, f)), 0700))
		must(t, os.WriteFile(filepath.Join(d.Root, f), []byte("abc"), 0600))
	}
	must(t, d.Refresh(ctx))
	if out, n := d.List("", "secret", 0, 100); n != 0 || len(out) > 0 {
		t.Fatal("search exposed protected paths")
	}
	if _, ok := d.Lookup("C/Windows/System32/secret.txt"); ok {
		t.Fatal("download exposed protected path")
	}
	if _, _, e := d.Text("C/Users/Ann/AppData/secret.txt"); e == nil {
		t.Fatal("text exposed")
	}
	if _, ok := d.Lookup("C/Users/Ann/Documents/ok.txt"); !ok {
		t.Fatal("lost ordinary file")
	}
	for _, x := range [][2]string{{"C", "WINDOWS"}, {"C/Users/Ann", "AppData"}, {"C/Users/Ann", "ntuser.dat"}, {"mixed", "authorized_keys"}, {"", "desktop.ini"}} {
		if e := d.Upload(ctx, x[0], x[1], 1, strings.NewReader("x")); e == nil {
			t.Fatal("upload", x)
		}
		if e := c.Apply(ctx, d, Action{Op: "mkdir", Path: x[0], Name: x[1]}); e == nil {
			t.Fatal("mkdir", x)
		}
	}
	for _, p := range []string{"C/Users", "C/Users/Ann", "mixed", "project"} {
		for _, op := range []string{"rename", "trash", "move"} {
			a := act(t, d, p, op)
			a.To = d.ID
			a.Name = "moved"
			if e := c.Apply(ctx, d, a); e == nil {
				t.Errorf("mutated protected ancestor %s %s", p, op)
			}
		}
	}
	for _, op := range []string{"copy", "move"} {
		a := act(t, d, "mixed/note.txt", op)
		a.To = other.ID
		a.Name = "pagefile.sys"
		if e := c.Apply(ctx, d, a); e == nil {
			t.Fatal(op, "created system file")
		}
	}
	content(t, d, "mixed/.ssh/private-key", "abc")
	content(t, d, "C/Windows/System32/secret.txt", "abc")
	// Check a restore request from a pre-upgrade private record.
	id := key()
	dir := filepath.Join(d.Root, trash, id)
	must(t, os.MkdirAll(dir, 0700))
	b, _ := json.Marshal(Recycled{id, "C/Windows/innocent.txt", "trash", time.Now()})
	must(t, os.WriteFile(filepath.Join(dir, "info.json"), b, 0600))
	must(t, os.WriteFile(filepath.Join(dir, "data"), []byte("x"), 0600))
	if e := c.Apply(ctx, d, Action{Op: "restore", Record: id}); e == nil {
		t.Fatal("restored into system")
	}
	if _, e := os.Stat(filepath.Join(dir, "data")); e != nil {
		t.Fatal("damaged old record")
	}
	snap := snapshot{Entries: []Entry{{Path: "C/Users/X/AppData/data"}, {Path: "C/Windows/System32/file"}, {Path: "C/Users/X/Pictures/ok.jpg", Size: 41}}}
	snap.build()
	snap.build()
	if snap.files != 1 || snap.bytes != 41 || len(snap.paths) != 1 {
		t.Fatal("cache retained hidden files")
	}
}
func TestProtectionRawAgent(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"Windows/secret.txt", "Users/user/AppData/config.txt", "Users/user/Desktop/ok.txt", "ordinary/autorun.inf", "photos/.ssh/id_ed25519", "photos/view.txt"} {
		p := filepath.Join(dir, f)
		must(t, os.MkdirAll(filepath.Dir(p), 0700))
		must(t, os.WriteFile(p, []byte("x"), 0600))
	}
	m, e := newVolumes([]Volume{{Label: "C", Path: dir, Write: true}}, nil)
	must(t, e)
	defer m.close()
	ls, err := m.Filelist(&sftp.Request{Method: "List", Filepath: "/C"})
	must(t, err)
	for _, st := range ls.(files) {
		if st.Name() == "Windows" {
			t.Fatal("directory exposed")
		}
	}
	for _, p := range []string{"/C/Windows/secret.txt", "/C/Users/user/AppData/config.txt", "/C/ordinary/autorun.inf", "/C/photos/.ssh/id_ed25519"} {
		if _, e := m.Filelist(&sftp.Request{Method: "Stat", Filepath: p}); e == nil {
			t.Error("stat", p)
		}
		if _, e := m.Fileread(&sftp.Request{Method: "Get", Filepath: p}); e == nil {
			t.Error("read", p)
		}
		if _, e := m.Filewrite(&sftp.Request{Method: "Put", Filepath: path.Dir(p) + "/new.sys", Flags: 42}); e == nil {
			t.Error("write", p)
		}
		if e := m.Filecmd(&sftp.Request{Method: "Rename", Filepath: p, Target: "/C/copied"}); e == nil {
			t.Error("rename", p)
		}
	}
	for _, p := range []string{"/C/Users", "/C/Users/user", "/C/photos", "/C/ordinary"} {
		if e := m.Filecmd(&sftp.Request{Method: "Rename", Filepath: p, Target: "/C/moved"}); e == nil {
			t.Error("moved ancestor", p)
		}
	}
	if e := m.Filecmd(&sftp.Request{Method: "Rename", Filepath: "/C/photos/view.txt", Target: "/C/Windows/moved.txt"}); e == nil {
		t.Fatal("moved into system")
	}
	if e := m.Filecmd(&sftp.Request{Method: "Rename", Filepath: "/C/photos/view.txt", Target: "/C/photos/new.txt"}); e != nil {
		t.Fatal("normal rename", e)
	}
	if _, e := os.Stat(filepath.Join(dir, "photos", "new.txt")); e != nil {
		t.Fatal(e)
	}
	if err := os.Link(filepath.Join(dir, "Windows", "secret.txt"), filepath.Join(dir, "alias.txt")); err == nil {
		if _, err := m.Fileread(&sftp.Request{Method: "Get", Filepath: "/C/alias.txt"}); err == nil {
			t.Fatal("hard link read")
		}
	}
	if err := os.Symlink(filepath.Join(dir, "Windows"), filepath.Join(dir, "alias")); err == nil {
		if _, err := m.Fileread(&sftp.Request{Method: "Get", Filepath: "/C/alias/secret.txt"}); err == nil {
			t.Fatal("symbolic link read")
		}
	}
	if _, err := m.Fileread(&sftp.Request{Method: "Get", Filepath: "/C/not-there"}); err == nil || err != ErrPath {
		t.Error("unexpected not found handling", err)
	}
}
