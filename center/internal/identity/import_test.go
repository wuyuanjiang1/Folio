package identity

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func sampleV4(p string) string {
	salt := "ABCDEFGHIJKLMNOP0123456789abCDEf"
	sum := sha256.Sum256([]byte(p + salt))
	return salt + ":" + hex.EncodeToString(sum[:])
}

func TestMigrationRoundTrip(t *testing.T) {
	for _, p := range []string{"中文_TEST_fixture_19", "例子", strings.Repeat("测", 30)} {
		dbpath := filepath.Join(t.TempDir(), "account.db")
		s, err := Open(dbpath)
		if err != nil {
			t.Fatal(err)
		}
		before := sampleV4(p)
		if err = s.ImportV4Admin("Local@example.invalid", before); err != nil {
			t.Fatal(err)
		}
		if err = s.ImportV4Admin("second@example.invalid", before); err == nil {
			t.Fatal("second import")
		}
		read := func() string {
			var v string
			if e := s.db.QueryRow("SELECT password_hash FROM users").Scan(&v); e != nil {
				t.Fatal(e)
			}
			return v
		}
		first := read()
		if !strings.HasPrefix(first, "v4b:") || strings.Contains(first, before[33:]) {
			t.Fatal("legacy verifier was not wrapped")
		}
		if _, _, err = s.Login("local@example.invalid", "fixture-not-the-current-password"); !errors.Is(err, ErrInvalidCredentials) || read() != first {
			t.Fatal("wrong password changed identity")
		}
		u, tok, err := s.Login("local@example.invalid", p)
		if err != nil || !u.Admin || tok == "" {
			t.Fatal("legitimate legacy login")
		}
		if (read() != first) != (validatePassword(p) == nil) {
			t.Fatal("incorrect promotion")
		}
		if err = s.Close(); err != nil {
			t.Fatal(err)
		}
		s, err = Open(dbpath)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err = s.Login(u.Name, p); err != nil {
			t.Fatal("restart login")
		}
		if err = s.ChangePassword(u.ID, p, "new-test-password-2026"); err != nil {
			t.Fatal(err)
		}
		if _, err = s.Resolve(tok); err == nil {
			t.Fatal("password change did not revoke sessions")
		}
		if _, _, err = s.Login(u.Name, p); err == nil {
			t.Fatal("old password accepted")
		}
		if _, _, err = s.Login(u.Name, "new-test-password-2026"); err != nil {
			t.Fatal("new password rejected")
		}
		if err = s.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestMigrationRejectsIncompleteRecords(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, test := range [][2]string{{"", sampleV4("fixture")}, {"a", ""}, {"a", "v3:demo"}, {"b", "a:" + strings.Repeat("0", 64)}, {"b", strings.Repeat("a", 32) + ":" + strings.Repeat("z", 64)}} {
		if db.ImportV4Admin(test[0], test[1]) == nil {
			t.Fatal("imported invalid account")
		}
	}
	users, err := db.List()
	if err != nil || len(users) != 0 {
		t.Fatal("partial import")
	}
	if _, e := db.Create("old-admin", "prior-password", true); e != nil {
		t.Fatal(e)
	}
	if db.ImportV4Admin("other", sampleV4("demo-test")) == nil {
		t.Fatal("import into non-empty account store")
	}
}
