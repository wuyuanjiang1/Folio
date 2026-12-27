package identity

import (
	"errors"
	"fmt"
	"path/filepath"
	"testing"
)

func TestPlaceStoreIsolationLimitsAndInboxUniqueness(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "places.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	if err := s.SavePlace("account/1", "inbox", "nas", "收件箱", "b1"); err != nil {
		t.Fatal(err)
	}
	// Same owner and device: setting a new inbox replaces the previous one.
	if err := s.SavePlace("account/1", "inbox", "nas", "投递目录", "b1"); err != nil {
		t.Fatal(err)
	}
	// Another device keeps its own inbox.
	if err := s.SavePlace("account/1", "inbox", "other", "inbox", "b2"); err != nil {
		t.Fatal(err)
	}
	// Inboxes are global per device: setting one on device "nas" from another
	// owner replaces the single global inbox for "nas".
	if err := s.SavePlace("account/2", "inbox", "nas", "别人的", "b1"); err != nil {
		t.Fatal(err)
	}
	if err := s.SavePlace("device/mac", "inbox", "nas", "桌面的", "b1"); err != nil {
		t.Fatal(err)
	}
	got, err := s.Places("account/1", "inbox")
	if err != nil || len(got) != 2 {
		t.Fatalf("inboxes=%+v err=%v", got, err)
	}
	// Every caller sees the same global inbox set regardless of owner argument.
	other, err := s.Places("account/2", "inbox")
	if err != nil || len(other) != 2 {
		t.Fatalf("inbox not global for other caller: %+v %v", other, err)
	}
	desk, err := s.Places("device/mac", "inbox")
	if err != nil || len(desk) != 2 || desk[0].Path != "桌面的" {
		t.Fatalf("desktop inbox view mismatch: %+v %v", desk, err)
	}
	// Removing an inbox matches device+path globally (not owner-specific).
	if err := s.RemovePlace("account/2", "inbox", "other", "inbox"); err != nil {
		t.Fatal(err)
	}
	if all, _ := s.Places("account/1", "inbox"); len(all) != 1 || all[0].Path != "桌面的" {
		t.Fatalf("global inbox remove failed: %+v", all)
	}

	// Per-owner pin cap is 12, independent per account / paired device.
	for i := 0; i < 12; i++ {
		if err := s.SavePlace("account/1", "pin", "nas", fmt.Sprintf("常用%d", i), "b1"); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SavePlace("account/1", "pin", "nas", "超额", "b1"); !errors.Is(err, ErrPlaceLimit) {
		t.Fatalf("expected ErrPlaceLimit, got %v", err)
	}
	// Updating an existing pin does not hit the cap.
	if err := s.SavePlace("account/1", "pin", "nas", "常用0", "b1-new"); err != nil {
		t.Fatal(err)
	}
	if err := s.SavePlace("account/2", "pin", "nas", "超额", "b1"); err != nil {
		t.Fatalf("other account pin blocked: %v", err)
	}

	// Exact removal only removes matching (device, path).
	if err := s.RemovePlace("account/1", "pin", "nas", "常用1"); err != nil {
		t.Fatal(err)
	}
	pins, err := s.Places("account/1", "pin")
	if err != nil || len(pins) != 11 {
		t.Fatalf("pins after exact remove: %d %v", len(pins), err)
	}

	// Conditional binding removal never deletes a newer replacement.
	if err := s.RemovePlaceIfBinding("account/1", "pin", "nas", "常用0", "stale-binding"); err != nil {
		t.Fatal(err)
	}
	if pins, _ = s.Places("account/1", "pin"); len(pins) != 11 {
		t.Fatal("stale conditional delete removed updated row")
	}
	if err := s.RemovePlaceIfBinding("account/1", "pin", "nas", "常用0", "b1-new"); err != nil {
		t.Fatal(err)
	}
	if pins, _ = s.Places("account/1", "pin"); len(pins) != 10 {
		t.Fatal("matching binding delete failed")
	}

	// Invalid kind or owner rejected.
	if _, err := s.Places("account/1", "star"); err == nil {
		t.Fatal("invalid kind accepted")
	}
	if err := s.SavePlace("", "pin", "nas", "a", "b"); err == nil {
		t.Fatal("empty owner accepted")
	}
}

func TestPlaceRelocationAndForgetDevice(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "places.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(s.SavePlace("account/1", "pin", "nas", "相册", "bind-nas"))
	must(s.SavePlace("account/1", "pin", "nas", "相册/2026", "bind-nas"))
	must(s.SavePlace("account/1", "pin", "nas", "相册_备份", "bind-nas"))
	must(s.SavePlace("account/1", "inbox", "nas", "相册/收件", "bind-nas"))
	must(s.SavePlace("device/mac", "inbox", "nas", "相册", "bind-nas"))
	must(s.SavePlace("account/1", "pin", "other", "相册", "bind-other"))

	// Component-boundary prefix rename on same device updates path and keeps binding.
	must(s.RelocateLocations("nas", "相册", "nas", "旅行"))
	pins, err := s.Places("account/1", "pin")
	if err != nil || len(pins) != 4 {
		t.Fatalf("pins=%+v err=%v", pins, err)
	}
	foundRenamed := false
	for _, p := range pins {
		if p.Device == "nas" && p.Path == "旅行/2026" && p.Binding == "bind-nas" {
			foundRenamed = true
		}
		if p.Device == "nas" && p.Path == "相册_备份" {
			// Untouched sibling prefix.
		} else if p.Path == "相册_备份" {
			t.Fatal("sibling prefix corrupted")
		}
	}
	if !foundRenamed {
		t.Fatalf("nested pin did not follow rename: %+v", pins)
	}

	// Trash (dest="") removes subtree pins and inboxes only on that device.
	must(s.RelocateLocations("nas", "旅行", "", ""))
	inboxes, err := s.Places("", "inbox")
	if err != nil || len(inboxes) != 0 {
		t.Fatalf("trash inbox cleanup wrong: %+v %v", inboxes, err)
	}
	must(s.RelocateLocations("other", "相册", "", ""))
	if pins, _ := s.Places("account/1", "pin"); len(pins) != 1 || pins[0].Path != "相册_备份" {
		t.Fatalf("trash removed unrelated pins: %+v", pins)
	}

	// ForgetDevice deletes pins/inboxes for that device AND the device's own namespace.
	must(s.ForgetDevice("nas"))
	if list, _ := s.Places("account/1", "pin"); len(list) != 0 {
		t.Fatalf("ForgetDevice left account pins on removed device: %+v", list)
	}
	if list, _ := s.Places("device/mac", "inbox"); len(list) != 0 {
		t.Fatalf("ForgetDevice left device inbox targeting removed device: %+v", list)
	}
	if list, _ := s.Places("account/1", "inbox"); len(list) != 0 {
		t.Fatal("unexpected inbox remaining")
	}
	// Unrelated device untouched.
	if err := s.SavePlace("account/1", "pin", "keep", "目录", "b"); err != nil {
		t.Fatal(err)
	}
	must(s.ForgetDevice("other"))
	if list, _ := s.Places("account/1", "pin"); len(list) != 1 {
		t.Fatal("ForgetDevice touched another device")
	}
}
