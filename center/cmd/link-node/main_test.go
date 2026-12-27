package main

import (
	"context"
	"errors"
	di "isletdrive.local/core/pkg/deviceindex"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRegistrationNoOverwrite(t *testing.T) {
	tmp := t.TempDir()
	p := filepath.Join(tmp, "device.json")
	l := di.Link{Address: "127.0.0.1:15213", ID: "link-" + strings.Repeat("a", 32), Secret: strings.Repeat("a", 64), Pin: strings.Repeat("b", 43)}
	if valid(di.Link{Writable: true}) {
		t.Fatal("missing fields")
	}
	other := l
	other.Folder = "/"
	if valid(other) {
		t.Fatal("directory")
	}
	other = l
	other.Writable = true
	if valid(other) {
		t.Fatal("write")
	}
	if e := create(p, l); e != nil {
		t.Fatal(e)
	}
	other = l
	other.ID = "link-" + strings.Repeat("c", 32)
	if create(p, other) == nil {
		t.Fatal("overwrote")
	}
	if e := register(context.Background(), p, strings.NewReader("invalid")); !errors.Is(e, di.ErrExists) {
		t.Fatal("already registered", e)
	}
	if runtime.GOOS != "windows" {
		if v, e := load(p); e != nil || v.ID != l.ID {
			t.Fatal(e)
		}
		if e := os.Chmod(p, 0644); e != nil {
			t.Fatal(e)
		}
		if _, e := load(p); e == nil {
			t.Fatal("unsafe file permissions")
		}
	}
}
func TestRejectStorageRootAndBadInvite(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("STATE_DIRECTORY", "/")
	if _, e := statePath(); e == nil {
		t.Fatal("root")
	}
	for _, code := range []string{"", "not-a-code", strings.Repeat("x", 1026)} {
		p := filepath.Join(tmp, "profile")
		if e := register(context.Background(), p, strings.NewReader(code)); e == nil {
			t.Fatal("bad code")
		}
		if _, e := os.Stat(p); !os.IsNotExist(e) {
			t.Fatal("created profile")
		}
	}
}
