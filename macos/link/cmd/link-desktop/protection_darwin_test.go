package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMacRoles(t *testing.T) {
	for _, role := range []string{"Recovery", "Preboot", "VM", "Update", "System", "Data", "Hardware", "xART", "unknown", "None", ""} {
		roles := "[]"
		if role != "" {
			roles = `["` + role + `"]`
		}
		raw := []byte(`{"Containers":[{"Volumes":[{"DeviceIdentifier":"disk9s1","Roles":` + roles + `}]}]}`)
		if dataVolume("disk9s1", raw) != (role == "None" || role == "") || dataVolume("disk9s3", raw) {
			t.Errorf("unexpected role policy: %q", role)
		}
	}
	if dataVolume("disk9s1", nil) {
		t.Fatal("invalid role inventory")
	}
}
func TestMacProtection(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"/System", "/system/Volumes/Data", "/Applications", "/usr", "/private", "/Library", "/Volumes", filepath.Join(home, "Library")} {
		if _, ok := identify(p); ok {
			t.Fatal("protected location was offered")
		}
	}
	if _, ok := identify("/"); !ok {
		t.Fatal("missing system drive")
	}
}
