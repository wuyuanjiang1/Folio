package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"isletdrive.local/core/internal/httpui"
	"isletdrive.local/core/internal/identity"
	di "isletdrive.local/core/pkg/deviceindex"
)

func TestJointNodeLifecycle(t *testing.T) {
	cat, l := di.OpenFixtureHub(t)
	socket := filepath.Join(t.TempDir(), "local")
	if len(socket) >= 100 {
		cwd, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		socket, err = filepath.Rel(cwd, socket)
		if err != nil {
			t.Fatal(err)
		}
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	paths := map[string]string{"/home/storage": t.TempDir(), "/srv": t.TempDir()}
	go di.ServeManagedStorage(listener, func() ([]di.ManagedRoot, error) {
		return []di.ManagedRoot{{Disk: testInventory()[0], Paths: paths, Stats: func() (*sftp.StatVFS, error) { return &sftp.StatVFS{Frsize: 100, Blocks: 1000, Bavail: 600}, nil }}}, nil
	})
	wait := func(predicate func() bool) {
		t.Helper()
		end := time.Now().Add(6 * time.Second)
		for time.Now().Before(end) {
			if predicate() {
				return
			}
			time.Sleep(time.Millisecond * 10)
		}
		t.Fatal("condition timeout")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- l.ServeManaged(ctx, socket, nil) }()
	wait(func() bool { return cat.Find(l.ID).Info().Online })
	settings, err := cat.ManagedSettings(l.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = cat.SetManaged(l.ID, di.DiskChange{LocalChange: di.LocalChange{Revision: settings.Revision, Selected: []di.LocalChoice{{ID: "disk-one", Writable: true}}}, ConfirmWrite: true}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("hub did not detach legacy agent")
	}
	state := controllerDir(t)
	ctl := controllerFixture(t, state, true)
	console, key := testKeyConsole(t, ctl)
	store, err := identity.Open(filepath.Join(t.TempDir(), "login.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	admin, err := store.Create("operator", "demo-joint-login-1", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Create("reader", "demo-joint-login-2", false); err != nil {
		t.Fatal(err)
	}
	center := &httpui.Server{Store: store, Cat: cat}
	web := center.Handler()
	defer center.Close()
	console.account = l.NodeAccount
	console.library = l.Library
	var cookie *http.Cookie
	call := func(method, path, body string, code int) *http.Response {
		t.Helper()
		r := httptest.NewRequest(method, "http://"+console.host+"/api/"+path, strings.NewReader(body))
		r.RemoteAddr = "127.0.0.1:12872"
		r.Header.Set("X-Islet-Node", "1")
		r.Header.Set("Origin", "http://"+console.host)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+key)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		console.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("%s %s: status %d wanted %d", method, path, w.Code, code)
		}
		if (code != 200 && strings.Contains(w.Body.String(), "disks")) || strings.Contains(w.Body.String(), "demo-joint-login") || strings.Contains(w.Body.String(), key) {
			t.Fatal("unexpected account or inventory content")
		}
		return w.Result()
	}
	call("GET", "session", "", 401)
	call("POST", "library", `{"op":"search","q":"initial"}`, 401)
	call("GET", "shares", "", 401)
	call("POST", "shares", `{"revision":"unknown","paused":true}`, 401)
	call("POST", "login", `{"name":"reader","password":"demo-joint-login-2"}`, 401)
	call("POST", "login", `{"name":"operator","password":"incorrect-password"}`, 401)
	login := func(password string) {
		t.Helper()
		res := call("POST", "login", `{"name":"operator","password":"`+password+`"}`, 200)
		cs := res.Cookies()
		if len(cs) != 1 || cs[0].Path != "/api/" || !cs[0].HttpOnly || cs[0].SameSite != http.SameSiteStrictMode || !validSession(cs[0].Value) {
			t.Fatal("missing scoped cookie")
		}
		cookie = cs[0]
		if _, err := store.Resolve(cookie.Value); err == nil {
			t.Fatal("node cookie usable on the center")
		}
		call("GET", "session", "", 200)
	}
	login("demo-joint-login-1")
	request := func(method string, change nodeChange, expected int) nodeStatus {
		t.Helper()
		body, _ := json.Marshal(change)
		r := httptest.NewRequest(method, "http://"+console.host+"/api/shares", bytes.NewReader(body))
		r.RemoteAddr = "127.0.0.1:48223"
		r.AddCookie(cookie)
		r.Header.Set("X-Islet-Node", "1")
		r.Header.Set("Origin", "http://"+console.host)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+key)
		w := httptest.NewRecorder()
		console.ServeHTTP(w, r)
		if w.Code != expected {
			t.Fatalf("status %d: %v", w.Code, w.Body.String())
		}
		var s nodeStatus
		if expected == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &s); err != nil {
				t.Fatal(err)
			}
		}
		return s
	}
	go func() { done <- ctl.serve(ctx, l, socket) }()
	d := cat.Find(l.ID)
	expect := func(modes string, write bool) nodeStatus {
		t.Helper()
		wait(func() bool {
			s := ctl.status()
			info := cat.DeviceInfo(d)
			return s.Online && !s.Pending && info.Online && info.Writable == write && len(info.Disks) == 1 && info.Disks[0].Limits == modes
		})
		return request("GET", nodeChange{}, 200)
	}
	s := expect("wr", true)
	if !s.Inherited || !s.Reconfirm || s.Disks[0].Roots[0].ID == "" || s.Disks[0].Roots[0].Effective != "rw" || s.Disks[0].Roots[1].Effective != "ro" {
		t.Fatalf("bad inheritance %+v", s)
	}
	base := "系统卷/home/storage"
	if err := d.Upload(ctx, base, "initial.txt", 2, strings.NewReader("ok")); err != nil {
		t.Fatal(err)
	}
	// Drive the real console, pinned hub and center HTTP handler. Only the
	// authenticated account is shared. Browser and node cookies stay distinct.
	_, webToken, err := store.Login(admin.Name, "demo-joint-login-1")
	if err != nil {
		t.Fatal(err)
	}
	api := func(handler http.Handler, token string, body string, want int) string {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/library", strings.NewReader(body))
		r.Header.Set("X-Islet", "1")
		r.Header.Set("Content-Type", "application/json")
		r.AddCookie(&http.Cookie{Name: "islet_sid", Value: token})
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("center library returned %d, wanted %d", w.Code, want)
		}
		return w.Body.String()
	}
	node := func(in map[string]any, code int) string {
		t.Helper()
		body, err := json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
		res := call("POST", "library", string(body), code)
		defer res.Body.Close()
		data, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	d.Browse(ctx, base, "")
	initial, exists := d.Lookup(base + "/initial.txt")
	if !exists {
		t.Fatal("file missing")
	}
	search := map[string]any{"op": "search", "q": "initial.txt", "type": "document", "device": l.ID}
	api(web, cookie.Value, `{"op":"saved"}`, 401)
	realCookie := cookie
	cookie = &http.Cookie{Name: nodeSessionCookie, Value: webToken}
	node(search, 401)
	cookie = realCookie
	if !strings.Contains(node(search, 200), initial.Path) {
		t.Fatal("node search missing file")
	}
	node(map[string]any{"op": "star", "device": l.ID, "path": initial.Path, "enabled": true}, 200)
	if !strings.Contains(api(web, webToken, `{"op":"saved"}`, 200), initial.Path) {
		t.Fatal("center did not see account favorite")
	}
	api(web, webToken, `{"op":"visit","device":"`+l.ID+`","path":"系统卷/home/storage/initial.txt"}`, 200)
	if !strings.Contains(node(map[string]any{"op": "recent"}, 200), initial.Path) {
		t.Fatal("node missing recent visit")
	}
	// The real console forwards a full-sized block over the node session.
	// A single Web request would not cover TLS framing, node auth, the
	// managed volume adapter, or the latter's no-replace publish protocol.
	const nonce = "9876543210abcdef9876543210abcdef"
	sendData := bytes.Repeat([]byte("Folio-12"), (768<<10)/8)
	start := map[string]any{"op": "sendStart", "nonce": nonce, "to": l.ID, "target": base, "files": []di.DeliveryFile{
		{Path: "邮包/空文件夹", Dir: true}, {Path: "邮包/视频样本.bin", Size: int64(len(sendData))}, {Path: "邮包/空文件"},
	}}
	var response struct{ Data di.DeliveryReceipt }
	if !strings.Contains(node(map[string]any{"op": "sendList", "device": l.ID, "path": base}, 200), `"writable":true`) {
		t.Fatal("writable root missing in delivery picker")
	}
	if err = json.Unmarshal([]byte(node(start, 200)), &response); err != nil || response.Data.ID == "" {
		t.Fatal("missing receipt", err)
	}
	job := response.Data.ID
	// The account can see its tasks; a different session of the same
	// account must not be able to append to or seal the staged upload.
	api(web, webToken, `{"op":"sendSeal","id":"`+job+`"}`, 410)
	node(map[string]any{"op": "sendChunk", "id": job, "offset": 0, "body": sendData}, 200)
	node(map[string]any{"op": "sendSeal", "id": job}, 200)
	wait(func() bool {
		var tasks struct{ Data struct{ Tasks []di.CopyTask } }
		if e := json.Unmarshal([]byte(api(web, webToken, `{"op":"tasks"}`, 200)), &tasks); e != nil {
			t.Fatal(e)
		}
		for _, jobView := range tasks.Data.Tasks {
			if jobView.ID != job {
				continue
			}
			if jobView.State == "failed" || jobView.State == "canceled" {
				t.Fatal(jobView.Message)
			}
			return jobView.State == "done" && jobView.Delivery && jobView.Bytes == int64(len(sendData))
		}
		return false
	})
	delivered, err := os.ReadFile(filepath.Join(paths["/home/storage"], "邮包", "视频样本.bin"))
	if err != nil || !bytes.Equal(delivered, sendData) {
		t.Fatal("bad node delivery", err)
	}
	if st, e := os.Stat(filepath.Join(paths["/home/storage"], "邮包", "空文件夹")); e != nil || !st.IsDir() {
		t.Fatal("empty directory not received")
	}
	if st, e := os.Stat(filepath.Join(paths["/home/storage"], "邮包", "空文件")); e != nil || st.Size() != 0 {
		t.Fatal("empty file not received")
	}
	read := map[string]any{"op": "read", "device": l.ID, "path": initial.Path, "offset": 0, "size": initial.Size, "length": 2, "modified": initial.Modified}
	if !strings.Contains(node(read, 200), `"body":"b2s="`) {
		t.Fatal("wrong remote bytes")
	}
	yes, no := true, false
	request("POST", nodeChange{Revision: s.Revision, Paused: &yes}, 200)
	s = expect("", false)
	for _, query := range []map[string]any{search, {"op": "saved"}, {"op": "recent"}} {
		if strings.Contains(node(query, 200), initial.Path) {
			t.Fatal("paused share exposed cached metadata")
		}
	}
	node(read, 409)
	if err := d.Upload(ctx, base, "forbidden.txt", 2, strings.NewReader("no")); err == nil {
		t.Fatal("paused write")
	}
	request("POST", nodeChange{Revision: s.Revision, Paused: &no}, 403)
	request("POST", nodeChange{Revision: s.Revision, Paused: &no, ConfirmWrite: true}, 200)
	s = expect("wr", true)
	ro := []nodeRule{{ID: s.Disks[0].Roots[0].ID, Mode: "ro"}}
	request("POST", nodeChange{Revision: s.Revision, Roots: ro}, 200)
	request("POST", nodeChange{Revision: s.Revision, Roots: []nodeRule{}}, 409)
	s = expect("r", false)
	d.Browse(ctx, "系统卷", "")
	d.Browse(ctx, "系统卷/home", "")
	if !strings.Contains(node(map[string]any{"op": "describe", "device": l.ID, "path": base}, 200), `"writable":false`) {
		t.Fatal("read-only folder advertised as writable")
	}
	start["nonce"] = "abbaabbaabbaabbaabbaabbaabbaabba"
	node(start, 403)
	if err := d.Upload(ctx, base, "also-forbidden.txt", 2, strings.NewReader("no")); err == nil {
		t.Fatal("read-only write")
	}
	d.Browse(ctx, base, "")
	if body, _, err := d.Text(base + "/initial.txt"); err != nil || body != "ok" {
		t.Fatal("read after downgrade", err)
	}
	request("POST", nodeChange{Revision: s.Revision, Roots: []nodeRule{}}, 200)
	s = expect("", false)
	if s.Inherited || s.Paused || s.Reconfirm {
		t.Fatal("wrong clear state")
	}
	if _, _, err := d.Text(base + "/initial.txt"); err == nil {
		t.Fatal("revoked root remains readable")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown timeout")
	}
	for _, query := range []map[string]any{search, {"op": "saved"}, {"op": "recent"}} {
		if strings.Contains(node(query, 200), initial.Path) {
			t.Fatal("revoked metadata still visible offline")
		}
	}
	c2 := controllerFixture(t, state, true)
	testLimits(t, c2, "--")
	ended := call("POST", "logout", "{}", 200)
	if len(ended.Cookies()) != 1 || ended.Cookies()[0].MaxAge >= 0 {
		t.Fatal("did not clear cookie")
	}
	call("GET", "shares", "", 401)
	node(search, 401)
	login("demo-joint-login-1")
	if err := store.ChangePassword(admin.ID, "demo-joint-login-1", "demo-replaced-3"); err != nil {
		t.Fatal(err)
	}
	call("GET", "session", "", 401)
	node(search, 401)
	call("POST", "shares", `{"revision":"old","paused":true}`, 401)
	login("demo-replaced-3")
	owner := fmt.Sprintf("account/%d", admin.ID)
	entries, err := store.Locations(owner, true)
	if err != nil {
		t.Fatal(err)
	}
	for i := len(entries); i < 500; i++ {
		if err := store.SaveLocation(owner, l.ID, fmt.Sprintf("old/%d", i), true); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.SaveLocation(owner, "unrelated", "new.txt", true); err != identity.ErrFavoriteLimit {
		t.Fatal("fixture was not full", err)
	}
	_, freshToken, err := store.Login(admin.Name, "demo-replaced-3")
	if err != nil {
		t.Fatal(err)
	}
	remove := httptest.NewRequest("POST", "/api/connect/remove", strings.NewReader(`{"id":"`+l.ID+`"}`))
	remove.Header.Set("X-Islet", "1")
	remove.Header.Set("Content-Type", "application/json")
	remove.AddCookie(&http.Cookie{Name: "islet_sid", Value: freshToken})
	answer := httptest.NewRecorder()
	web.ServeHTTP(answer, remove)
	if answer.Code != 200 {
		t.Fatal("remove", answer.Code, answer.Body.String())
	}
	if err := store.SaveLocation(owner, "unrelated", "new.txt", true); err != nil {
		t.Fatal("device favorites did not release quota", err)
	}
	if saved, err := store.Locations(owner, true); err != nil || len(saved) != 1 || saved[0].Device != "unrelated" {
		t.Fatal("unexpected remaining favorites", len(saved), err)
	}
	call("GET", "shares", "", 503)
	node(search, 503)
}
