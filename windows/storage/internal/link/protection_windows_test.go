package link

import (
	"github.com/pkg/sftp"
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
	"testing"
)

func TestProtectClientBinaries(t *testing.T) {
	for _, name := range []string{"islet-desktop.exe", "ISLET-STORAGE.EXE", "cloudreve-desktop.exe"} {
		if !blockedName(name) || ViewerPathAllowed("Test/C/"+name) {
			t.Errorf("client binary name allowed: %s", name)
		}
	}
}

func TestProtectWindowsNativeAttributes(t *testing.T) {
	// AppData is protected in production. Build the test tree outside it.
	base, err := os.Getwd()
	must(t, err)
	t.Setenv("TMP", base)
	t.Setenv("TEMP", base)
	dir := t.TempDir()
	m, e := newVolumes([]Volume{{Label: "C", Path: dir, Write: true}}, nil)
	must(t, e)
	defer m.close()
	for name, flags := range map[string]uint32{"inner": windows.FILE_ATTRIBUTE_HIDDEN, "state": windows.FILE_ATTRIBUTE_SYSTEM} {
		name, flags := name, flags
		t.Run(name, func(t *testing.T) {
			base := filepath.Join(dir, name)
			child := filepath.Join(base, "docs", "manual.txt")
			direct := filepath.Join(dir, name+".txt")
			ordinary := filepath.Join(dir, name+"-ordinary")
			must(t, os.MkdirAll(filepath.Dir(child), 0700))
			must(t, os.MkdirAll(ordinary, 0700))
			must(t, os.WriteFile(child, []byte("guarded"), 0600))
			must(t, os.WriteFile(direct, []byte("guarded"), 0600))
			for _, p := range []string{base, direct} {
				ptr, err := windows.UTF16PtrFromString(p)
				must(t, err)
				old, err := windows.GetFileAttributes(ptr)
				must(t, err)
				must(t, windows.SetFileAttributes(ptr, old|flags))
				defer windows.SetFileAttributes(ptr, old)
			}
			if AllowedShareRoot(base) || AllowedShareRoot(filepath.Dir(child)) || AllowedShareRoot(direct) {
				t.Fatal("allowed explicit selection of attribute-protected root")
			}
			if !AllowedShareRoot(ordinary) || !AllowedShareRoot(filepath.Join(ordinary, "new.txt")) {
				t.Fatal("ordinary destination denied")
			}
			ls, e := m.Filelist(&sftp.Request{Method: "List", Filepath: "/C"})
			must(t, e)
			for _, st := range ls.(files) {
				if st.Name() == name || st.Name() == name+".txt" {
					t.Fatal("listed", st.Name())
				}
			}
			if _, err := m.Filewrite(&sftp.Request{Filepath: "/C/" + name + "/docs/new.txt", Flags: 42}); err == nil {
				t.Fatal("wrote inside protected parent")
			}
			for _, p := range []string{"/C/" + name + "/docs/manual.txt", "/C/" + name + ".txt"} {
				if _, err := m.Fileread(&sftp.Request{Filepath: p}); err == nil {
					t.Fatal("read", p)
				}
				if e := m.Filecmd(&sftp.Request{Method: "Rename", Filepath: p, Target: "/C/out.txt"}); e == nil {
					t.Fatal("renamed", p)
				}
			}
		})
	}
}

func must(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}
