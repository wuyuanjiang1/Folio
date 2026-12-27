package deviceindex

import (
	"encoding/json"
	"github.com/pkg/sftp"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"
)

func TestDarwinSystemSandbox(t *testing.T) {
	// No server or network. All write operations below target this temporary home.
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	t.Setenv("HOME", dir)
	cfg, err := os.UserConfigDir()
	must(t, err)
	must(t, os.MkdirAll(filepath.Join(cfg, "Cloudreve Desktop Link"), 0700))
	m, err := newVolumes([]Volume{{Label: "Mac", Path: "/", Write: true}}, []string{"/System", "/Library", "/Applications", "/Volumes", cfg})
	must(t, err)
	defer m.close()
	for _, p := range []string{"/Mac/System", "/Mac/sYsTeM/file", "/Mac/Applications/App", "/Mac/Library", "/Mac/Volumes/Recovery", "/Mac" + cfg, "/Mac" + dir, "/Mac", "/Mac/.cloudreve-trash"} {
		if _, _, err := m.route(p, true); err == nil {
			t.Fatal("unprotected target")
		}
	}
	src := "/Mac" + dir + "/测试 + #.txt"
	w, err := m.Filewrite(&sftp.Request{Method: "Open", Filepath: src, Flags: 2 | 8 | 32})
	must(t, err)
	_, err = w.WriteAt([]byte("test"), 0)
	must(t, err)
	must(t, w.(interface{ Close() error }).Close())
	id := strings.Repeat("a", 32)
	bin := "/" + path.Join(trash, id)
	must(t, m.Filecmd(&sftp.Request{Method: "Mkdir", Filepath: bin}))
	info, err := m.Filewrite(&sftp.Request{Method: "Open", Filepath: bin + "/info.json"})
	must(t, err)
	meta, err := json.Marshal(Recycled{ID: id, Path: strings.TrimPrefix(src, "/"), Reason: "trash"})
	must(t, err)
	_, err = info.WriteAt(meta, 0)
	must(t, err)
	must(t, info.(interface{ Close() error }).Close())
	must(t, m.Filecmd(&sftp.Request{Method: "Rename", Filepath: src, Target: bin + "/data"}))
	if _, err := os.Stat(filepath.Join(cfg, "Cloudreve Desktop Link", trash, id, "data")); err != nil {
		t.Fatal(err)
	}
	must(t, m.Filecmd(&sftp.Request{Method: "Rename", Filepath: bin + "/data", Target: src}))
	must(t, m.Filecmd(&sftp.Request{Method: "Remove", Filepath: bin + "/info.json"}))
	must(t, m.Filecmd(&sftp.Request{Method: "Rmdir", Filepath: bin}))
	data, err := os.ReadFile(strings.TrimPrefix(src, "/Mac"))
	must(t, err)
	if string(data) != "test" {
		t.Fatal("restore mismatch")
	}
}
