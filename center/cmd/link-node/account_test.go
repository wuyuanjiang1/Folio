package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	di "isletdrive.local/core/pkg/deviceindex"
)

func TestConsoleAccountRequired(t *testing.T) {
	m := new(fakeConsole)
	c, key := testKeyConsole(t, m)
	token := strings.Repeat("A", 43)
	const login = `{"name":"example","password":"test-login-only"}`
	const write = `{"revision":"demo","roots":[]}`
	ask := func(method, path, body, cookie string, status int) *http.Response {
		t.Helper()
		r := httptest.NewRequest(method, "http://"+c.host+"/api/"+path, strings.NewReader(body))
		r.RemoteAddr = "127.0.0.1:11010"
		r.Header.Set("Authorization", "Bearer "+key)
		r.Header.Set("Origin", "http://"+c.host)
		r.Header.Set("X-Islet-Node", "1")
		r.Header.Set("Content-Type", "application/json")
		if cookie != "" {
			r.AddCookie(&http.Cookie{Name: nodeSessionCookie, Value: cookie})
		}
		w := httptest.NewRecorder()
		c.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s status %d, want %d", method, path, w.Code, status)
		}
		for _, secret := range []string{token, key, "test-login-only"} {
			if strings.Contains(w.Body.String(), secret) {
				t.Fatal("sensitive data in body")
			}
		}
		if status != 200 && strings.Contains(w.Body.String(), "revision") {
			t.Fatal("leaked node status")
		}
		return w.Result()
	}
	ask("GET", "shares", "", "", 401)
	ask("GET", "session", "", "invalid", 401)
	ask("POST", "shares", write, "", 401)
	ask("GET", "login", "", "", 405)
	ask("GET", "logout", "", "", 405)
	ask("POST", "session", "{}", "", 405)
	ask("POST", "login", login+"{}", "", 400)
	ask("POST", "login", `{"name":"example","password":"test","admin":true}`, "", 400)
	ask("POST", "login", login, "", 503)
	ask("GET", "shares", "", token, 503)
	status := 401
	c.account = func(ctx context.Context, req di.NodeAccountRequest) (di.NodeAccountResult, error) {
		if req.Action == "login" && (req.Name != "example" || req.Password != "test-login-only" || req.Session != "") {
			t.Fatal("unexpected login payload")
		}
		if req.Action != "login" && (req.Session != token || req.Password != "" || req.Name != "") {
			t.Fatal("credential reuse")
		}
		out := di.NodeAccountResult{Status: status, Name: "example"}
		if req.Action == "login" && status == 200 {
			out.Session = token
		}
		return out, nil
	}
	ask("GET", "shares", "", token, 401)
	ask("POST", "shares", write, token, 401)
	ask("POST", "login", login, "", 401)
	status = 429
	ask("POST", "login", login, "", 429)
	status = 200
	cookies := ask("POST", "login", login, "", 200).Cookies()
	if len(cookies) != 1 || cookies[0].Value != token || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].Path != "/api/" {
		t.Fatal("unexpected cookie")
	}
	ask("GET", "session", "", token, 200)
	ask("GET", "shares", "", token, 200)
	if m.calls != 0 {
		t.Fatal("unauthorized change")
	}
	ask("POST", "shares", write, token, 200)
	c.account = func(context.Context, di.NodeAccountRequest) (di.NodeAccountResult, error) {
		return di.NodeAccountResult{Status: 200, Name: "example"}, errors.New("unavailable")
	}
	ask("POST", "shares", write, token, 503)
	cleared := ask("POST", "logout", "{}", token, 503).Cookies()
	if len(cleared) != 1 || cleared[0].MaxAge >= 0 || m.calls != 1 {
		t.Fatal("failed logout/rejected write")
	}
}
