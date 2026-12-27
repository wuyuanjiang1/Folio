package httpui

import (
	"encoding/json"
	"isletdrive.local/core/internal/identity"
	"isletdrive.local/core/pkg/deviceindex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func emptyServer(t *testing.T) (*Server, identity.User, identity.User) {
	t.Helper()
	t.Setenv("ISLET_SECURE_COOKIE", "")
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	d := t.TempDir()
	b, _ := json.Marshal(deviceindex.Config{Cache: filepath.Join(d, "index"), IntervalSeconds: 300})
	file := filepath.Join(d, "devices.json")
	if err := os.WriteFile(file, b, 0600); err != nil {
		t.Fatal(err)
	}
	c, e := deviceindex.Load(file)
	if e != nil {
		t.Fatal(e)
	}
	store, e := identity.Open(":memory:")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { store.Close() })
	a, e := store.Create("admin", "demo-long-admin", true)
	if e != nil {
		t.Fatal(e)
	}
	u, e := store.Create("member", "demo-long-user", false)
	if e != nil {
		t.Fatal(e)
	}
	server := &Server{Store: store, Cat: c}
	t.Cleanup(server.Close)
	return server, a, u
}
func TestSessionAndAuthorization(t *testing.T) {
	s, a, u := emptyServer(t)
	serve := s.Handler()
	req := func(method, path, body, token string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("X-Islet", "1")
		r.Header.Set("Content-Type", "application/json")
		if token != "" {
			r.AddCookie(&http.Cookie{Name: "islet_sid", Value: token})
		}
		w := httptest.NewRecorder()
		serve.ServeHTTP(w, r)
		if strings.Contains(w.Body.String(), "password_hash") || (token != "" && strings.Contains(w.Body.String(), token)) {
			t.Fatal("unexpected sensitive data in response")
		}
		return w
	}
	login := req("POST", "/api/login", "{\"name\":\"admin\",\"password\":\"demo-long-admin\"}", "")
	if login.Code != 200 {
		t.Fatal(login.Code, login.Body.String())
	}
	cs := login.Result().Cookies()
	if len(cs) != 1 || !cs[0].HttpOnly || cs[0].SameSite != http.SameSiteStrictMode || cs[0].Name != "islet_sid" || cs[0].Path != "/" {
		t.Fatal("invalid cookie")
	}
	admin := cs[0].Value
	_, member, e := s.Store.Login(u.Name, "demo-long-user")
	if e != nil {
		t.Fatal(e)
	}
	for _, path := range []string{"/api/users", "/api/devices", "/api/local", "/api/endpoint", "/api/devices/one/list", "/api/devices/one/content", "/api/devices/one/disks", "/api/devices/one/text", "/api/devices/one/trash"} {
		if req("GET", path, "", "").Code != 401 || req("GET", path, "", member).Code != 403 {
			t.Errorf("GET %s lacks access control", path)
		}
	}
	for _, path := range []string{"/api/users", "/api/users/state", "/api/local", "/api/explorer", "/api/connect/pair", "/api/devices/one/disks", "/api/devices/one/action", "/api/devices/one/scan", "/api/devices/one/upload"} {
		if req("POST", path, "{}", "").Code != 401 || req("POST", path, "{}", member).Code != 403 {
			t.Errorf("POST %s lacks access control", path)
		}
	}
	if req("GET", "/api/devices", "", admin).Code != 200 {
		t.Fatal("admin denied")
	}
	for _, path := range []string{"/api/v4/admin/device-index", "/api/v4/file", "/api/v4/site/config/basic", "/dav", "/internal/identity", "/devices.json", "/accounts.db", "/.link.key", "/static/config.js"} {
		if rec := req("GET", path, "", admin); rec.Code != 404 {
			t.Errorf("unexpected route %s %d", path, rec.Code)
		}
	}
	if err := s.Store.Disable(a.ID, u.ID, true); err != nil {
		t.Fatal(err)
	}
	for _, malformed := range []string{"{\"id\":2}", "{\"id\":2,\"disabled\":null}", "{\"id\":2,\"disabled\":false,\"extra\":1}", "{\"id\":2,\"disabled\":false} {}"} {
		if x := req("POST", "/api/users/state", malformed, admin); x.Code != 400 {
			t.Errorf("malformed input accepted %d", x.Code)
		}
	}
	if _, _, e = s.Store.Login(u.Name, "demo-long-user"); e == nil {
		t.Error("unexpected account change")
	}
	if req("POST", "/api/logout", "{}", admin).Code != 200 || req("GET", "/api/session", "", admin).Code != 401 {
		t.Fatal("logout failed")
	}
}
func TestOriginAndCookie(t *testing.T) {
	s, _, _ := emptyServer(t)
	serve := s.Handler()
	for _, x := range []struct {
		target, origin, secure, header string
		status                         int
	}{
		{"http", "http://example.com", "", "", 403},
		{"http", "http://else.example", "", "1", 403},
		{"http", "https://example.com", "", "1", 403},
		{"http", "http://example.com", "1", "1", 403},
		{"https", "http://example.com", "", "1", 403},
		{"https", "https://example.com", "", "1", 200},
		{"http", "https://example.com", "1", "1", 200},
		{"http", "http://example.com", "", "1", 200},
	} {
		t.Setenv("ISLET_SECURE_COOKIE", x.secure)
		r := httptest.NewRequest("POST", x.target+"://example.com/api/login", strings.NewReader("{\"name\":\"admin\",\"password\":\"demo-long-admin\"}"))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", x.origin)
		r.Header.Set("X-Islet", x.header)
		w := httptest.NewRecorder()
		serve.ServeHTTP(w, r)
		if w.Code != x.status {
			t.Errorf("origin %+v got %d", x, w.Code)
			continue
		}
		if w.Code == 200 && w.Result().Cookies()[0].Secure != (x.secure == "1" || x.target == "https") {
			t.Error("secure cookie mismatch")
		}
	}
}
func TestAccessLimits(t *testing.T) {
	s, _, _ := emptyServer(t)
	serve := s.Handler()
	for i := 0; i < 32; i++ {
		r := httptest.NewRequest("POST", "/api/login", strings.NewReader("{\"name\":\"admin\",\"password\":\"not-the-pass\"}"))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Islet", "1")
		w := httptest.NewRecorder()
		serve.ServeHTTP(w, r)
		if w.Code == 429 {
			return
		}
		if w.Code != 401 {
			t.Fatal(w.Code)
		}
	}
	t.Error("login limiter missing")
}
