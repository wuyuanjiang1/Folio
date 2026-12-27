package main

import (
	"encoding/json"
	di "github.com/cloudreve/Cloudreve/v4/pkg/deviceindex"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestLegacyUpgrade(t *testing.T) {
	dir := t.TempDir()
	m := &manager{dir: dir, exe: filepath.Join(dir, "Cloudreve-Link.exe"), location: filepath.Join(dir, ".cloudreve-disks.json"), status: "paused"}
	b, _ := json.Marshal(di.Link{Folder: dir, ID: "link-old", Secret: strings.Repeat("0", 64), Writable: true, Address: "localhost:15213"})
	file := filepath.Join(dir, ".cloudreve-link.json")
	if e := os.WriteFile(file, b, 0600); e != nil {
		t.Fatal(e)
	}
	if e := m.load(); e != nil || !m.cfg.Paused || len(m.cfg.Shares) != 0 || m.cfg.Link.ID != "link-old" {
		t.Fatal("migration")
	}
	orig, _ := os.ReadFile(file)
	if string(orig) != string(b) {
		t.Fatal("changed old configuration")
	}
}

func TestSelectionIdentity(t *testing.T) {
	ds := disks()
	if len(ds) == 0 {
		t.Fatal("no disks found")
	}
	for _, d := range ds {
		v := di.Volume{Path: d.Path, Identity: d.Identity, Label: d.Label}
		m := &manager{dir: t.TempDir(), exe: filepath.Join(t.TempDir(), "app")}
		if len(available([]di.Volume{v})) != 1 {
			t.Error("not available", d.Label)
		}
		if e := validate([]di.Volume{v}, m, true); e != nil {
			t.Error(d.Label, e)
		}
		v.Write = true
		if d.System && (runtime.GOOS == "windows" || runtime.GOOS == "darwin") {
			if validate([]di.Volume{v}, m, true) != nil || len(available([]di.Volume{v})) != 1 {
				t.Fatal("system drive unavailable")
			}
			if validate([]di.Volume{v}, m, false) == nil {
				t.Fatal("read-only pairing allowed writes")
			}
			m.cfg.Link.ID = "test"
			m.cfg.Link.Writable = true
			if _, err := m.action(request{Op: "apply", Shares: []di.Volume{v}}); err == nil || !strings.Contains(err.Error(), "确认系统盘") {
				t.Fatal("missing confirmation guard", err)
			}
		} else if d.System && validate([]di.Volume{v}, m, true) == nil {
			t.Fatal("unexpected system volume writable")
		}
		v.Identity = "not-original"
		if len(available([]di.Volume{v})) > 0 {
			t.Fatal("substitution accepted")
		}
	}
}
