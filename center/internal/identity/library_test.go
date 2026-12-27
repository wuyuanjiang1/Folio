package identity

import (
	"errors"
	"fmt"
	"path/filepath"
	"testing"
)

func TestLocationPersistenceAndIsolation(t *testing.T) {
	file := filepath.Join(t.TempDir(), "library.db")
	s, err := Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	mustSave := func(owner, dev, p string, star bool) {
		t.Helper()
		if e := s.SaveLocation(owner, dev, p, star); e != nil {
			t.Fatal(e)
		}
	}
	list := func(owner string, star bool, n int) []Location {
		t.Helper()
		got, e := s.Locations(owner, star)
		if e != nil || len(got) != n {
			t.Fatalf("want %d got %d: %v", n, len(got), e)
		}
		return got
	}
	mustSave("account/1", "nas", "工作", true)
	mustSave("account/1", "nas", "工作", true)
	mustSave("device/mac", "pc", "a", true)
	mustSave("account/2", "pc", "a", true)
	for i := 0; i < 104; i++ {
		mustSave("account/1", "nas", fmt.Sprintf("%d.txt", i), false)
	}
	mustSave("account/1", "nas", "8.txt", false)
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(file)
	if err != nil {
		t.Fatal(err)
	}
	if list("account/1", true, 1)[0].Path != "工作" || list("account/1", false, 100)[0].Path != "8.txt" {
		t.Fatal("wrong location after restart")
	}
	list("device/mac", false, 0)
	if s.ClearVisits("account/1") != nil {
		t.Fatal("clear")
	}
	list("account/1", false, 0)
	list("account/1", true, 1)
	if s.RemoveStar("account/1", "nas", "工作") != nil {
		t.Fatal("remove")
	}
	list("account/1", true, 0)
	if s.ForgetDevice("mac") != nil {
		t.Fatal("forget")
	}
	list("device/mac", true, 0)
	list("account/2", true, 1)
}

func TestLocationBound(t *testing.T) {
	s, e := Open(":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	for i := 0; i < 500; i++ {
		if e = s.SaveLocation("device/one", "nas", fmt.Sprintf("%d", i), true); e != nil {
			t.Fatal(e)
		}
	}
	if s.SaveLocation("device/one", "nas", "3", true) != nil || !errors.Is(s.SaveLocation("device/one", "nas", "500", true), ErrFavoriteLimit) {
		t.Fatal("favorites cap")
	}
}

func TestLocationRelocation(t *testing.T) {
	s, e := Open(":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	for _, p := range []string{"照片", "照片/a.txt", "照片_2/a.txt", "照片/a.txt/x"} {
		for _, star := range []bool{true, false} {
			if e = s.SaveLocation("account/1", "nas", p, star); e != nil {
				t.Fatal(e)
			}
		}
	}
	if e = s.RelocateLocations("nas", "照片", "pc", "新相册/春"); e != nil {
		t.Fatal(e)
	}
	if e = s.RelocateLocations("pc", "新相册/春/a.txt", "", ""); e != nil {
		t.Fatal(e)
	}
	for _, star := range []bool{true, false} {
		r, e := s.Locations("account/1", star)
		if e != nil || len(r) != 2 || r[0].Device != "nas" || r[0].Path != "照片_2/a.txt" || r[1].Device != "pc" || r[1].Path != "新相册/春" {
			t.Fatalf("%+v, err=%v", r, e)
		}
	}
}
