package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	di "isletdrive.local/core/pkg/deviceindex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fakeConsole struct {
	calls int
	last  nodeChange
	err   error
}

func (m *fakeConsole) status() nodeStatus { return nodeStatus{Revision: "demo", Online: true} }
func (m *fakeConsole) apply(v nodeChange) (nodeStatus, error) {
	m.calls++
	m.last = v
	return m.status(), m.err
}

func testKeyConsole(t *testing.T, ctl webPolicy) (*nodeConsole, string) {
	t.Helper()
	file := filepath.Join(t.TempDir(), "testkey")
	key := strings.Repeat("ae", 32)
	if e := os.WriteFile(file, []byte(key+"\n"), 0600); e != nil {
		t.Fatal(e)
	}
	t.Setenv("ISLET_NODE_KEY_FILE", file)
	t.Setenv("ISLET_NODE_LISTEN", "127.0.0.1:15214")
	c, e := newConsole(ctl)
	if e != nil {
		t.Fatal(e)
	}
	return c, key
}

func TestConsoleAuthorization(t *testing.T) {
	m := new(fakeConsole)
	c, key := testKeyConsole(t, m)
	c.account = func(ctx context.Context, req di.NodeAccountRequest) (di.NodeAccountResult, error) {
		if req.Action != "session" || req.Session != strings.Repeat("A", 43) {
			t.Fatal("wrong session request")
		}
		return di.NodeAccountResult{Status: 200, Name: "demo"}, nil
	}
	const good = `{"revision":"demo","roots":[{"id":"demo-id","mode":"ro"}]}`
	for _, tc := range []struct {
		title string
		tweak func(r *http.Request)
		code  int
	}{
		{"valid", nil, 200},
		{"read", func(r *http.Request) { r.Method = "GET"; r.Header.Del("Origin") }, 200},
		{"no key", func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"key in query", func(r *http.Request) { r.URL.RawQuery = "key=" + key }, 403},
		{"cross origin", func(r *http.Request) { r.Header.Set("Origin", "http://evil.invalid") }, 403},
		{"non-local", func(r *http.Request) { r.RemoteAddr = "192.0.2.5:31415"; r.Header.Set("X-Forwarded-For", "127.0.0.1") }, 401},
		{"dns rebinding", func(r *http.Request) { r.Host = "evil.invalid" }, 403},
		{"no header", func(r *http.Request) { r.Header.Del("X-Islet-Node") }, 403},
		{"no origin", func(r *http.Request) { r.Header.Del("Origin") }, 403},
		{"cross site", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403},
		{"preflight", func(r *http.Request) { r.Method = "OPTIONS" }, 405},
		{"form", func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }, 415},
		{"extra object", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader(good + "{}")) }, 400},
		{"unknown field", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader(`{"revision":"test","path":"/tmp"}`)) }, 400},
		{"oversize", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader(good + strings.Repeat(" ", 33000))) }, 400},
		{"no revision", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader(`{"paused":true}`)) }, 400},
		{"file", func(r *http.Request) { r.Method = "GET"; r.URL.Path = "/device.json" }, 404},
	} {
		t.Run(tc.title, func(t *testing.T) {
			r := httptest.NewRequest("POST", "http://"+c.host+"/api/shares", strings.NewReader(good))
			r.Header.Set("X-Islet-Node", "1")
			r.Header.Set("Origin", "http://"+c.host)
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Authorization", "Bearer "+key)
			r.RemoteAddr = "127.0.0.1:34567"
			r.AddCookie(&http.Cookie{Name: nodeSessionCookie, Value: strings.Repeat("A", 43)})
			if tc.tweak != nil {
				tc.tweak(r)
			}
			w := httptest.NewRecorder()
			c.ServeHTTP(w, r)
			if w.Code != tc.code || strings.Contains(w.Body.String(), key) || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
				t.Fatalf("status %d expected %d", w.Code, tc.code)
			}
		})
	}
	if m.calls != 1 || len(m.last.Roots) != 1 || m.last.Roots[0].Mode != "ro" {
		t.Fatal("unexpected writes")
	}
	for err, code := range map[error]int{di.ErrChanged: 409, di.ErrPath: 400, di.ErrBusy: 409, di.ErrDenied: 403, errors.New("sensitive"): 500} {
		m.err = err
		r := httptest.NewRequest("POST", "http://"+c.host+"/api/shares", strings.NewReader(good))
		r.RemoteAddr = "127.0.0.1:301"
		r.AddCookie(&http.Cookie{Name: nodeSessionCookie, Value: strings.Repeat("A", 43)})
		r.Header.Set("X-Islet-Node", "1")
		r.Header.Set("Origin", "http://"+c.host)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+key)
		w := httptest.NewRecorder()
		c.ServeHTTP(w, r)
		if w.Code != code || strings.Contains(w.Body.String(), "sensitive") {
			t.Errorf("status for %v: %d", err, w.Code)
		}
	}
}

func TestConsoleBindPolicy(t *testing.T) {
	m := new(fakeConsole)
	c, _ := testKeyConsole(t, m)
	for _, a := range []string{"0.0.0.0:15214", "192.168.1.2:15214", "[::]:15214", "127.0.0.1:0", "localhost:15214", "100.64.10.4:15214"} {
		t.Setenv("ISLET_NODE_LISTEN", a)
		t.Setenv("ISLET_NODE_OWNER", "")
		if _, e := newConsole(m); e == nil {
			t.Fatalf("unsafe listener %s", a)
		}
	}
	t.Setenv("ISLET_NODE_LISTEN", c.host)
	if e := os.Chmod(os.Getenv("ISLET_NODE_KEY_FILE"), 0644); e != nil {
		t.Fatal(e)
	}
	if _, e := newConsole(m); e == nil {
		t.Fatal("world-readable key")
	}
	t.Setenv("ISLET_NODE_LISTEN", "100.64.10.2:15214")
	t.Setenv("ISLET_NODE_OWNER", "951")
	if _, e := newConsole(m); e != nil {
		t.Fatal(e)
	}
}

type fakePeerTransport func(*http.Request) (*http.Response, error)

func (f fakePeerTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestConsoleTailnetIdentity(t *testing.T) {
	const valid = `{"UserProfile":{"ID":951},"Node":{"StableID":"nabc","User":951,"Addresses":["100.64.10.2/32"]}}`
	r := httptest.NewRequest("GET", "http://100.64.10.1:15214/api/shares", nil)
	r.RemoteAddr = "100.64.10.2:7777"
	r.Header.Set("X-Forwarded-For", "100.64.10.3")
	var reply string
	client := &http.Client{Transport: fakePeerTransport(func(q *http.Request) (*http.Response, error) {
		if q.URL.Query().Get("addr") != r.RemoteAddr || q.Header.Get("Sec-Tailscale") != "localapi" {
			t.Fatal("identity request")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(reply))}, nil
	})}
	for _, test := range []struct {
		body   string
		id     uint64
		stable string
		pass   bool
	}{
		{valid, 951, "", true}, {valid, 951, "nabc", true}, {valid, 951, "nother", false}, {valid, 0, "", false}, {valid, 954, "", false},
		{strings.Replace(valid, "/32", "/24", 1), 951, "", false},
		{strings.Replace(valid, "100.64.10.2", "100.64.10.9", 1), 951, "", false},
		{strings.Replace(valid, "951", "952", 1), 951, "", false},
		{strings.Replace(valid, `"Node":{`, `"Node":{"Expired":true,`, 1), 951, "", false},
		{strings.Replace(valid, `"Node":{`, `"Node":{"Tags":["tag:shared"],`, 1), 951, "", false},
		{"{}", 951, "", false}, {"error", 951, "", false},
	} {
		reply = test.body
		if got := webPeer(r, client, test.id, test.stable); got != test.pass {
			t.Errorf("WhoIs %s stable %s got %t", test.body, test.stable, got)
		}
	}
}
func TestConsolePrivateAssets(t *testing.T) {
	c, _ := testKeyConsole(t, new(fakeConsole))
	for _, path := range []string{"/", "/node.js", "/node.css", "/stylekit.js", "/stylekit.css"} {
		r := httptest.NewRequest("GET", "http://"+c.host+path, nil)
		w := httptest.NewRecorder()
		c.ServeHTTP(w, r)
		if w.Code != 200 || w.Body.Len() < 80 || strings.Contains(w.Body.String(), "device.json") || json.Valid(w.Body.Bytes()) {
			t.Errorf("asset %v %d", path, w.Code)
		}
	}
}
