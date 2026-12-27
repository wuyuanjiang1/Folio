//go:build without_winfsp

package main

import (
	"os"
	"path/filepath"
	"testing"

	di "isletdrive.local/windows/internal/link"
)

func TestNoDriveBuildPreservesSettings(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "explorer.json")
	const pref = `{"Device":"test","Letter":"W","Enabled":true}`
	if err := os.WriteFile(file, []byte(pref), 0600); err != nil {
		t.Fatal(err)
	}
	m := &manager{dir: dir, explorer: newExplorer(dir, di.Link{ID: "test"})}
	if m.explorer != nil {
		t.Fatal("unexpected drive controller")
	}
	state, err := m.action(request{Op: "explorerState"})
	if err != nil || state.(map[string]any)["Status"] != "unsupported" {
		t.Fatal("missing unsupported status")
	}
	for _, op := range []string{"explorerSet", "explorerOpen", "explorerRetry"} {
		if _, err := m.action(request{Op: op, Enabled: true}); err == nil {
			t.Fatalf("%s allowed in build without mount support", op)
		}
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != pref {
		t.Fatal("drive preference changed")
	}
}
