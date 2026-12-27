package main

import (
	di "isletdrive.local/windows/internal/link"

	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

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
		if d.System && runtime.GOOS == "windows" {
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
