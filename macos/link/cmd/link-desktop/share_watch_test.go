package main

import (
	"os"
	"path/filepath"
	"testing"

	di "github.com/cloudreve/Cloudreve/v4/pkg/deviceindex"
)

// Only the selected roots are observed. Changes under a share should not
// make the host reopen its session and validate every volume again.
func TestIdleShareRootChanges(t *testing.T) {
	base := t.TempDir()
	selected := filepath.Join(base, "inbox")
	shares := []di.Volume{{Label: "inbox", Path: selected}}
	missing := shareRootState(shares)
	if err := os.Mkdir(selected, 0700); err != nil {
		t.Fatal(err)
	}
	initial := shareRootState(shares)
	if sameRoots(initial, missing) {
		t.Fatal("missed new mount")
	}
	if err := os.WriteFile(filepath.Join(selected, "child"), []byte("new"), 0600); err != nil {
		t.Fatal(err)
	}
	if !sameRoots(initial, shareRootState(shares)) {
		t.Fatal("a child triggered a volume check")
	}
	if err := os.Rename(selected, selected+"-old"); err != nil {
		t.Fatal(err)
	}
	if sameRoots(initial, shareRootState(shares)) {
		t.Fatal("missed unmount")
	}
	if err := os.Mkdir(selected, 0700); err != nil {
		t.Fatal(err)
	}
	if sameRoots(initial, shareRootState(shares)) {
		t.Fatal("missed root replacement")
	}
}
