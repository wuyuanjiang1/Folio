package httpui

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	di "isletdrive.local/core/pkg/deviceindex"
)

func TestLibraryUnindexedDeviceHasNoLastDate(t *testing.T) {
	data, err := json.Marshal(libraryRow{Name: "New device"})
	if err != nil {
		t.Fatal(err)
	}
	var row map[string]any
	if err := json.Unmarshal(data, &row); err != nil {
		t.Fatal(err)
	}
	if _, ok := row["last"]; ok {
		t.Fatalf("unexpected index date before first listing: %s", data)
	}
}

func TestAccountLibraryLifecycle(t *testing.T) {
	require := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	if !di.AllowedShareRoot(os.TempDir()) {
		cwd, err := os.Getwd()
		require(err)
		base, err := os.MkdirTemp(cwd, "library-tests-")
		require(err)
		t.Cleanup(func() { require(os.Remove(base)) })
		for _, name := range []string{"TMPDIR", "TMP", "TEMP"} {
			t.Setenv(name, base)
		}
	}
	s, admin, user := emptyServer(t)
	config := di.Config{Cache: t.TempDir(), IntervalSeconds: 60}
	for i, id := range []string{"photos", "archive"} {
		folder := t.TempDir()
		require(os.WriteFile(filepath.Join(folder, di.Marker), []byte(id), 0600))
		require(os.Mkdir(filepath.Join(folder, "共享"), 0700))
		require(os.WriteFile(filepath.Join(folder, "共享", "合影.jpg"), []byte("hello"), 0600))
		require(os.WriteFile(filepath.Join(folder, "共享", ".hidden"), nil, 0600))
		require(os.WriteFile(filepath.Join(folder, "共享", "desktop.ini"), nil, 0600))
		if i == 0 {
			for n := 0; n < 61; n++ {
				require(os.WriteFile(filepath.Join(folder, fmt.Sprintf("期末%02d.pdf", n)), []byte("sample"), 0600))
			}
		}
		config.Devices = append(config.Devices, di.Source{ID: id, Name: "资料盘", Root: folder, Writable: true})
	}
	cat, err := di.New(config)
	require(err)
	s.Cat = cat
	ctx := context.Background()
	for _, dev := range cat.All() {
		require(dev.Refresh(ctx))
	}
	_, token, err := s.Store.Login(admin.Name, "demo-long-admin")
	require(err)
	_, member, err := s.Store.Login(user.Name, "demo-long-user")
	require(err)
	handler := s.Handler()
	defer s.Close()
	type object = map[string]any
	invoke := func(endpoint, session string, req any, want int) json.RawMessage {
		t.Helper()
		body, err := json.Marshal(req)
		require(err)
		method := "POST"
		if req == nil {
			method = "GET"
		}
		r := httptest.NewRequest(method, endpoint, bytes.NewReader(body))
		r.Header.Set("X-Islet", "1")
		r.Header.Set("Content-Type", "application/json")
		if session != "" {
			r.AddCookie(&http.Cookie{Name: "islet_sid", Value: session})
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("op %v: status %d wanted %d: %.160s", req, w.Code, want, w.Body.String())
		}
		var out struct{ Data json.RawMessage }
		require(json.Unmarshal(w.Body.Bytes(), &out))
		return out.Data
	}
	call := func(req object, want int) json.RawMessage {
		t.Helper()
		return invoke("/api/library", token, req, want)
	}
	page := func(req object, want int) libraryPageData {
		t.Helper()
		var p libraryPageData
		require(json.Unmarshal(call(req, 200), &p))
		if p.Total != want {
			t.Fatalf("wrong results count for %v: %d want %d", req, p.Total, want)
		}
		return p
	}
	for _, api := range []string{"/api/library", "/api/explorer-transfer"} {
		invoke(api, "", object{"op": "search"}, 401)
		invoke(api, member, object{"op": "tasks"}, 403)
	}
	for _, bad := range []object{{"op": "search", "owner": "account/2"}, {"op": "list", "path": "../other"}, {"op": "visit", "device": "photos", "path": "共享/.hidden"}, {"op": "list", "offset": -1}, {"op": "search", "q": strings.Repeat("x", 513)}, {"op": "read", "path": "desktop.ini"}, {"op": "star", "device": "photos"}, {"op": "search", "device": "../foo"}, {"op": "unknown"}} {
		call(bad, 400)
	}
	img := page(object{"op": "search", "type": "image", "q": "合影"}, 2)
	if len(img.Items) != 2 || len(img.Devices) != 2 || !img.CanTransfer || img.Items[0].Label == img.Items[1].Label {
		t.Fatal("device labels or capabilities", img)
	}
	for _, item := range img.Items {
		if item.Name != "资料盘" || item.Path != "共享/合影.jpg" || item.Last.IsZero() || !item.Online {
			t.Fatal(item)
		}
	}
	p1 := page(object{"op": "search", "type": "document", "q": "期末", "device": "photos"}, 61)
	p2 := page(object{"op": "search", "type": "document", "q": "期末", "device": "photos", "offset": 60}, 61)
	if len(p1.Items) != 60 || len(p2.Items) != 1 || p1.Items[59].Path == p2.Items[0].Path {
		t.Fatal("pagination")
	}
	page(object{"op": "search", "q": "desktop.ini"}, 0)
	page(object{"op": "search", "q": ".hidden"}, 0)
	dir := page(object{"op": "children", "device": "photos", "path": "共享"}, 1)
	if dir.Revision == "" || dir.Items[0].Path != "共享/合影.jpg" {
		t.Fatal("live folder", dir)
	}
	e := dir.Items[0]
	chunk := object{"op": "read", "device": "photos", "path": e.Path, "modified": e.Modified, "size": 5, "offset": 1, "length": 3}
	for _, verify := range []bool{false, true} {
		chunk["verify"] = verify
		var result object
		require(json.Unmarshal(call(chunk, 200), &result))
		if result["digest"] != fmt.Sprintf("%x", sha256.Sum256([]byte("ell"))) || result["size"] != float64(5) {
			t.Fatalf("range digest: %v", result)
		}
		if _, present := result["body"]; present == verify || !verify && result["body"] != "ZWxs" {
			t.Fatal("range body", result)
		}
	}
	delete(chunk, "verify")
	chunk["size"] = 10
	call(chunk, 409)
	chunk["length"] = 1<<20 + 1
	call(chunk, 400)
	call(object{"op": "star", "device": "photos", "path": e.Path, "enabled": true}, 200)
	call(object{"op": "visit", "device": "photos", "path": e.Path}, 200)
	page(object{"op": "saved"}, 1)
	if !bytes.Contains(invoke("/api/devices/photos/list?path=共享", token, nil, 200), []byte(`"starred":true`)) {
		t.Fatal("native list missing star")
	}
	// Paired identities do not inherit the administrator's locations or write access.
	peer := di.LibraryPeer{ID: "fixture", Allowed: func() bool { return true }, CanCopy: func() bool { return false }}
	paired := func(req object, status int) json.RawMessage {
		t.Helper()
		raw, err := json.Marshal(req)
		require(err)
		res := s.pairedLibrary(ctx, peer, "", raw)
		if res.Status != status {
			t.Fatalf("%v -> %d %s", req, res.Status, res.Error)
		}
		return res.Data
	}
	if !bytes.Contains(paired(object{"op": "saved"}, 200), []byte(`"total":0`)) {
		t.Fatal("account leaked")
	}
	paired(object{"op": "visit", "device": "photos", "path": e.Path}, 200)
	call(object{"op": "clearRecent"}, 200)
	page(object{"op": "recent"}, 0)
	if !bytes.Contains(paired(object{"op": "recent"}, 200), []byte(`"total":1`)) {
		t.Fatal("clear crossed identities")
	}
	paired(object{"op": "read", "device": "photos", "path": e.Path}, 403)
	paired(object{"op": "read", "device": "photos", "path": e.Path, "verify": true}, 403)
	copyRequest := object{"op": "copy", "items": []reference{{"photos", e.Path}}, "to": "archive", "target": ""}
	paired(copyRequest, 403)
	var result struct {
		Tasks []di.CopyTask `json:"tasks"`
	}
	require(json.Unmarshal(call(copyRequest, 200), &result))
	if len(result.Tasks) != 1 {
		t.Fatal(result)
	}
	id := result.Tasks[0].ID
	paired(object{"op": "control", "action": "cancel", "id": id}, 403)
	end := time.Now().Add(6 * time.Second)
	for {
		require(json.Unmarshal(call(object{"op": "tasks"}, 200), &result))
		if len(result.Tasks) != 1 {
			t.Fatal("task lost")
		}
		v := result.Tasks[0]
		if v.State == "done" {
			break
		}
		if v.State == "failed" || time.Now().After(end) {
			t.Fatal("copy", v)
		}
		time.Sleep(10 * time.Millisecond)
	}
	got, err := os.ReadFile(filepath.Join(config.Devices[1].Root, "合影.jpg"))
	require(err)
	if string(got) != "hello" {
		t.Fatal("bad copy")
	}
	call(object{"op": "control", "id": id, "action": "dismiss"}, 200)
	action := object{"op": "rename", "starred": false, "path": e.Path, "name": "家人.jpg", "modified": e.Modified, "size": 5, "dir": false}
	invoke("/api/devices/photos/action", token, action, 200)
	favorites := page(object{"op": "saved"}, 1)
	if favorites.Items[0].Path != "共享/家人.jpg" {
		t.Fatal("rename did not update stars")
	}
	call(object{"op": "children", "device": "photos", "path": "共享", "revision": dir.Revision}, 409)
	delete(action, "name")
	action["op"] = "trash"
	action["path"] = favorites.Items[0].Path
	action["modified"] = favorites.Items[0].Modified
	invoke("/api/devices/photos/action", token, action, 200)
	page(object{"op": "saved"}, 0)
	if stars, err := s.Store.Locations(accountOwner(admin.ID), true); err != nil || len(stars) != 0 {
		t.Fatal("dangling stars", err)
	}
	// Restart without the mount. Keep names and last-known time only.
	cold, err := di.New(config)
	require(err)
	reloaded := &Server{Store: s.Store, Cat: cold}
	handler = reloaded.Handler()
	defer reloaded.Close()
	offline := page(object{"op": "search", "q": "期末", "type": "document"}, 61)
	if offline.Items[0].Online || offline.Items[0].Writable || offline.Items[0].Last.IsZero() {
		t.Fatal("offline status", offline.Items[0])
	}
	call(object{"op": "children", "device": "photos", "path": "共享"}, 409)
	invoke("/api/logout", token, object{}, 200)
	call(object{"op": "tasks"}, 401)
}
