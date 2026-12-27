package identity

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPersistenceAndRevocation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "示例 #1 & test.db")
	db, e := Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer func() { db.Close() }()
	admin, e := db.Create(" 王 Admin ", "first-islet-password", true)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = db.Create("王 aDmiN", "different-pass", false); e == nil {
		t.Fatal("implicit duplicate")
	}
	if _, e = db.Create("user", "too-short", false); e == nil {
		t.Fatal("short password")
	}
	u, e := db.Create("Reader", "reader-very-long", false)
	if e != nil {
		t.Fatal(e)
	}
	session, token, e := db.Login("王 admin", "first-islet-password")
	if e != nil || !session.Admin {
		t.Fatal(e)
	}
	_, other, e := db.Login("reader", "reader-very-long")
	if e != nil {
		t.Fatal(e)
	}
	if db.Disable(admin.ID, admin.ID, true) == nil || db.Disable(u.ID, admin.ID, true) == nil {
		t.Fatal("invalid disable accepted")
	}
	if e = db.Disable(admin.ID, u.ID, true); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Resolve(other); e == nil {
		t.Fatal("disabled user")
	}
	if e = db.Disable(admin.ID, u.ID, false); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Resolve(other); e == nil {
		t.Fatal("old session revived")
	}
	if e = db.Close(); e != nil {
		t.Fatal(e)
	}
	data, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	if bytes.Contains(data, []byte(token)) || bytes.Contains(data, []byte("first-islet-password")) {
		t.Fatal("cleartext data in sqlite")
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(path)
		if st.Mode().Perm()&0077 != 0 {
			t.Fatal("database readable by others")
		}
	}
	db, e = Open(path)
	if e != nil {
		t.Fatal(e)
	}
	if found, e := db.Resolve(token); e != nil || found.ID != admin.ID {
		t.Fatal("lost session", e)
	}
	if e = db.ChangePassword(admin.ID, "invalid-islet", "changed-new-password"); e == nil {
		t.Fatal("bad current password")
	}
	if e = db.ChangePassword(admin.ID, "first-islet-password", "changed-new-password"); e != nil {
		t.Fatal(e)
	}
	if _, e := db.Resolve(token); e == nil {
		t.Fatal("password change did not revoke")
	}
	who, token, e := db.Login(admin.Name, "changed-new-password")
	if e != nil {
		t.Fatal(e)
	}
	b, _ := json.Marshal(who)
	if bytes.Contains(b, []byte("password")) || bytes.Contains(b, []byte(token)) {
		t.Fatal("user leak")
	}
	if e = db.Logout(token); e != nil {
		t.Fatal(e)
	}
	if _, e := db.Resolve(token); e == nil {
		t.Fatal("logout failed")
	}
}
func TestSessionLimitExpiryAndConcurrency(t *testing.T) {
	db, e := Open(":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	name, pw := "test", "isolated-test-password"
	if _, e := db.Create(name, pw, true); e != nil {
		t.Fatal(e)
	}
	sessions := make(chan string, 10)
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, v, e := db.Login(name, pw)
			if e != nil {
				t.Error(e)
				return
			}
			sessions <- v
		}()
	}
	wg.Wait()
	close(sessions)
	live := map[string]bool{}
	for token := range sessions {
		if _, err := db.Resolve(token); err == nil {
			live[token] = true
		}
	}
	if len(live) != 8 {
		t.Fatalf("sessions %d", len(live))
	}
	if _, err := db.db.Exec("UPDATE sessions SET expires_at=?", time.Now().Add(-time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	for token := range live {
		if _, e := db.Resolve(token); e == nil {
			t.Fatal("expired session allowed")
		}
	}
}

func TestPasswordBounds(t *testing.T) {
	db, e := Open(":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	p := strings.Repeat("x", 72)
	if _, e = db.Create("bound", p, true); e != nil {
		t.Fatal(e)
	}
	if _, e = db.Create("too_long", p+"y", true); e == nil {
		t.Error("creation accepted unsupported password length")
	}
	if _, _, e = db.Login("bound", p+"y"); e == nil {
		t.Error("login accepted unsupported password length")
	}
	if e = db.ChangePassword(1, p+"z", "another-long-password"); e == nil {
		t.Error("change accepted unsupported current password length")
	}
}
