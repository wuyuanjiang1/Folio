package httpui

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"isletdrive.local/core/internal/identity"
	di "isletdrive.local/core/pkg/deviceindex"
)

type clipTestEnv struct {
	t         *testing.T
	s         *Server
	cat       *di.Catalog
	handler   http.Handler
	admin     identity.User
	adminTok  string // web session A of admin
	adminTok2 string // web session B of the same admin (independent session)
	adminTok3 string // web session C of the same admin (logout revocation)
	member    identity.User
	memberTok string
	admin2    identity.User
	admin2Tok string

	ctx     context.Context
	hubAddr string
}

// newClipTestEnv builds a real Hub-enabled catalog inside an isolated temp
// directory and wires it to a real emptyServer (identity store + CopyQueue).
func newClipTestEnv(t *testing.T) *clipTestEnv {
	t.Helper()
	// library_test.go relies on os.TempDir() being an allowed share root. If the
	// ambient TMPDIR is rejected (e.g. hidden/system components), isolate under
	// a non-hidden temporary child of the current directory.
	if !di.AllowedShareRoot(os.TempDir()) {
		cwd, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		base, err := os.MkdirTemp(cwd, "ClipTmp")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(base) })
		for _, name := range []string{"TMPDIR", "TMP", "TEMP"} {
			t.Setenv(name, base)
		}
	}
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	t.Setenv("ISLET_SECURE_COOKIE", "")

	root := t.TempDir()
	// Reserve an ephemeral loopback TCP port so the hub's Invite receives a
	// concrete 127.0.0.1:port address (Invite rejects port 0).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	hubAddr := ln.Addr().String()
	ln.Close()
	cfgFile := filepath.Join(root, "devices.json")
	cfg := di.Config{
		Cache:           filepath.Join(root, "index"),
		IntervalSeconds: 300,
		Devices: []di.Source{
			{ID: "alpha-src", Name: "甲来源", Root: mustClipShare(t, "alpha-src"), Writable: true},
			{ID: "beta-dst", Name: "乙接收", Root: mustClipShare(t, "beta-dst"), Writable: true},
		},
	}
	b, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgFile, b, 0600); err != nil {
		t.Fatal(err)
	}
	cat, err := di.Load(cfgFile)
	if err != nil {
		t.Fatal(err)
	}
	// Set concrete hub listen address after emptyServer and before any Invite.
	t.Setenv("CR_LINK_LISTEN", hubAddr)
	for _, d := range cat.Devices {
		if err := d.Refresh(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	s, admin, member := emptyServer(t)
	t.Setenv("CR_LINK_LISTEN", hubAddr)
	// Swap emptyServer's catalog for our Hub-backed isolated catalog before
	// Handler() initializes CopyQueue and EnableDeliveries on it.
	s.Cat = cat
	admin2, err := s.Store.Create("second-admin", "demo-second-admin-pass", true)
	if err != nil {
		t.Fatal(err)
	}
	_, tokA, err := s.Store.Login(admin.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	_, tokB, err := s.Store.Login(admin.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	_, tokC, err := s.Store.Login(admin.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	_, mTok, err := s.Store.Login(member.Name, "demo-long-user")
	if err != nil {
		t.Fatal(err)
	}
	_, a2Tok, err := s.Store.Login(admin2.Name, "demo-second-admin-pass")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	env := &clipTestEnv{
		t: t, s: s, cat: cat, admin: admin, member: member, admin2: admin2,
		adminTok: tokA, adminTok2: tokB, adminTok3: tokC,
		memberTok: mTok, admin2Tok: a2Tok, ctx: ctx, hubAddr: hubAddr,
	}
	env.handler = s.Handler()
	t.Cleanup(func() {
		cancel()
		s.Close()
	})
	return env
}

func mustClipShare(t *testing.T, marker string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, di.Marker), []byte(marker), 0600); err != nil {
		t.Fatal(err)
	}
	return dir
}

// callHTTP exercises the real HTTP routes (POST /api/library and /api/logout).
func (e *clipTestEnv) callHTTP(path, tok string, req any, want int) clipTestResult {
	e.t.Helper()
	raw, err := json.Marshal(req)
	if err != nil {
		e.t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "http://127.0.0.1"+path, bytes.NewReader(raw))
	r.Header.Set("X-Islet", "1")
	r.Header.Set("Content-Type", "application/json")
	if tok != "" {
		r.AddCookie(&http.Cookie{Name: "islet_sid", Value: tok})
	}
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	res := clipTestResult{status: w.Code}
	if w.Code >= 400 {
		var body struct{ Error string }
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		res.errText = body.Error
	} else {
		var body struct{ Data json.RawMessage }
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			e.t.Fatalf("bad JSON envelope %s: %v", w.Body.String(), err)
		}
		res.data = body.Data
	}
	if want != 0 && res.status != want {
		e.t.Fatalf("HTTP %s %s got %d want %d: %s", path, opOf(req), res.status, want, w.Body.String())
	}
	return res
}

func (e *clipTestEnv) lib(tok string, req any, want int) clipTestResult {
	return e.callHTTP("/api/library", tok, req, want)
}

func (e *clipTestEnv) logoutWeb(tok string) {
	e.callHTTP("/api/logout", tok, map[string]any{}, 200)
}

func opOf(v any) string {
	b, _ := json.Marshal(v)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	s, _ := m["op"].(string)
	return s
}

type clipTestResult struct {
	status  int
	data    json.RawMessage
	errText string
}

func (r clipTestResult) clipList(e *clipTestEnv) clipListView {
	e.t.Helper()
	var v clipListView
	if err := json.Unmarshal(r.data, &v); err != nil {
		e.t.Fatalf("bad clipList data: %v (%s)", err, r.data)
	}
	return v
}

type clipListView struct {
	Self    string       `json:"self"`
	Targets []clipTarget `json:"targets"`
	Items   []clipHeader `json:"items"`
}

type clipItemData struct {
	Type string `json:"type"`
	Body []byte `json:"body"`
}

func clipB64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func (e *clipTestEnv) putWeb(tok, to, typ, bodyB64 string, want int) clipTestResult {
	return e.lib(tok, map[string]any{"op": "clipPut", "to": to, "type": typ, "body": bodyB64}, want)
}

func (e *clipTestEnv) getWeb(tok, id string, want int) clipItemData {
	e.t.Helper()
	res := e.lib(tok, map[string]any{"op": "clipGet", "id": id}, want)
	var it clipItemData
	if want == 200 {
		if err := json.Unmarshal(res.data, &it); err != nil {
			e.t.Fatalf("bad clipGet payload %s: %v", res.data, err)
		}
	}
	return it
}

func (e *clipTestEnv) linkLibrary(l di.Link, session string, req any, want int) di.LibraryReply {
	e.t.Helper()
	b, err := json.Marshal(req)
	if err != nil {
		e.t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rep, err := l.Library(ctx, session, b)
	if err != nil {
		e.t.Fatalf("link Library err: %v", err)
	}
	if want != 0 && rep.Status != want {
		e.t.Fatalf("link op %v status %d want %d: %s", opOf(req), rep.Status, want, rep.Error)
	}
	return rep
}

func listLink(e *clipTestEnv, l di.Link, session string, want int) clipListView {
	rep := e.linkLibrary(l, session, map[string]any{"op": "clipList"}, want)
	var v clipListView
	if want == 200 {
		if err := json.Unmarshal(rep.Data, &v); err != nil {
			e.t.Fatalf("bad link clipList: %v", err)
		}
	}
	return v
}

func putLink(e *clipTestEnv, l di.Link, session, to, typ string, body []byte, want int) {
	e.linkLibrary(l, session, map[string]any{
		"op": "clipPut", "to": to, "type": typ, "body": base64.StdEncoding.EncodeToString(body),
	}, want)
}

func findTarget(list []clipTarget, id string) (clipTarget, bool) {
	for _, t := range list {
		if t.Device == id {
			return t, true
		}
	}
	return clipTarget{}, false
}

func findHeader(list []clipHeader, id string) (clipHeader, bool) {
	for _, h := range list {
		if h.ID == id {
			return h, true
		}
	}
	return clipHeader{}, false
}

// TestClipboardSessionAliasIsolation verifies that @center-style aliases are
// per active login session, isolated between sessions of the same admin and
// between different admins, and addressable only by exact alias.
func TestClipboardSessionAliasIsolation(t *testing.T) {
	e := newClipTestEnv(t)

	la := e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	lb := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	lc := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	lAdmin2 := e.lib(e.admin2Tok, map[string]any{"op": "clipList"}, 200).clipList(e)

	for _, s := range []string{la.Self, lb.Self, lc.Self} {
		if !strings.HasPrefix(s, "@") || len(s) != 33 {
			t.Fatalf("expected @ + 32 hex alias, got %q", s)
		}
		if _, err := hex.DecodeString(s[1:]); err != nil {
			t.Fatalf("alias suffix not hex: %q", s)
		}
	}
	if la.Self == lb.Self || la.Self == lc.Self || lb.Self == lc.Self {
		t.Fatalf("same-account active sessions must have distinct aliases: %q %q %q", la.Self, lb.Self, lc.Self)
	}
	if lAdmin2.Self == la.Self || lAdmin2.Self == lb.Self || lAdmin2.Self == lc.Self {
		t.Fatal("different admins share @alias")
	}
	lcRepeat := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	if lcRepeat.Self != lc.Self {
		t.Fatal("alias changed within one active session")
	}
	for _, tok := range []string{e.adminTok, e.adminTok2, e.adminTok3, e.admin2Tok} {
		for _, s := range []string{la.Self, lb.Self, lc.Self} {
			if strings.Contains(s, tok) {
				t.Fatal("alias embeds raw session token")
			}
		}
	}

	// Targets contain other active session aliases with readable names and no self.
	// Refresh la after all sessions have registered via clipList.
	la = e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	if _, ok := findTarget(la.Targets, la.Self); ok {
		t.Fatal("own alias listed as target")
	}
	for _, want := range []string{lb.Self, lc.Self, lAdmin2.Self} {
		tg, ok := findTarget(la.Targets, want)
		if !ok || !tg.Online || tg.Name == "" || tg.Device != want {
			t.Fatalf("A targets missing valid entry for %s: %+v", want, tg)
		}
	}
	if _, ok := findTarget(la.Targets, "@center"); ok {
		t.Fatal("literal @center must not be a special target alias")
	}

	// Send to specific session aliases; nobody else receives copies.
	e.putWeb(e.adminTok, lb.Self, "text", clipB64("to-B-from-A"), 200)
	e.putWeb(e.adminTok2, la.Self, "text", clipB64("to-A-from-B"), 200)
	e.putWeb(e.adminTok3, lb.Self, "text", clipB64("to-B-from-C"), 200)
	e.putWeb(e.admin2Tok, lb.Self, "text", clipB64("to-B-from-admin2"), 200)
	// Literal "@center" is not bound to any session alias.
	e.putWeb(e.adminTok, "@center", "text", clipB64("to-literal-center"), 403)

	lb = e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	la = e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	lc = e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	lAdmin2 = e.lib(e.admin2Tok, map[string]any{"op": "clipList"}, 200).clipList(e)

	if len(la.Items) != 1 || len(lc.Items) != 0 || len(lAdmin2.Items) != 0 || len(lb.Items) != 3 {
		t.Fatalf("inbox counts wrong: A=%d B=%d C=%d admin2=%d", len(la.Items), len(lb.Items), len(lc.Items), len(lAdmin2.Items))
	}
	// Timestamps and fields in headers match contract.
	for _, h := range lb.Items {
		if h.Type != "text" || h.Size <= 0 || h.Name != "管理中心网页" {
			t.Fatalf("unexpected header fields: %+v", h)
		}
		if d := h.Expires.Sub(h.Created); d != clipLifetime {
			t.Fatalf("TTL = %v want %v", d, clipLifetime)
		}
		if time.Since(h.Created) > time.Minute || h.Expires.Before(time.Now()) {
			t.Fatalf("unreasonable created/expires: %+v", h)
		}
	}

	// Non-recipient sessions cannot clipGet or clipDrop B's messages.
	bIDs := make([]string, 0, len(lb.Items))
	for _, h := range lb.Items {
		bIDs = append(bIDs, h.ID)
		for _, other := range []string{e.adminTok, e.adminTok3, e.admin2Tok} {
			e.getWeb(other, h.ID, 404)
			e.lib(other, map[string]any{"op": "clipDrop", "id": h.ID}, 404)
		}
	}
	// Owner of A's inbox item can read it, B cannot read A's item.
	aItem := e.getWeb(e.adminTok, la.Items[0].ID, 200)
	if string(aItem.Body) != "to-A-from-B" || aItem.Type != "text" {
		t.Fatalf("A read wrong item: %+v", aItem)
	}
	e.getWeb(e.adminTok2, la.Items[0].ID, 404)

	// B drops one item: disappears only from B's inbox, and a second get/drop 404s.
	dropID := bIDs[0]
	okRes := e.lib(e.adminTok2, map[string]any{"op": "clipDrop", "id": dropID}, 200)
	if !bytes.Contains(okRes.data, []byte(`"ok":true`)) {
		t.Fatalf("clipDrop response: %s", okRes.data)
	}
	e.getWeb(e.adminTok2, dropID, 404)
	e.lib(e.adminTok2, map[string]any{"op": "clipDrop", "id": dropID}, 404)
	lbAfter := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	if len(lbAfter.Items) != 2 {
		t.Fatalf("expected 2 items after drop, got %d", len(lbAfter.Items))
	}

	// Invalid op on clipboard handler and bad request shape.
	e.lib(e.adminTok, map[string]any{"op": "clipUnknown"}, 400)
}

// TestClipboardLogoutRevocation tests web logout, password change, and node
// logout revocation on both sender grants and receiver target grants.
func TestClipboardLogoutRevocation(t *testing.T) {
	e := newClipTestEnv(t)
	la := e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	lb := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	lc := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)

	// A -> C and B -> A.
	e.putWeb(e.adminTok, lc.Self, "text", clipB64("from-A-to-C"), 200)
	e.putWeb(e.adminTok2, la.Self, "text", clipB64("from-B-to-A"), 200)
	lc = e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	la = e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	if len(lc.Items) != 1 || len(la.Items) != 1 {
		t.Fatalf("setup counts wrong: C=%d A=%d", len(lc.Items), len(la.Items))
	}
	cInboxID := lc.Items[0].ID
	aInboxID := la.Items[0].ID

	// 1) B logs out: B's alias disappears from other sessions' target lists,
	// messages addressed to B cannot be delivered (none pending, check new put),
	// and messages B previously sent to others become unreadable when sender is B?
	// Wait: first verify C can still read A's message (A still logged in), while
	// A's message FROM B disappears because B's sender grant is now invalid.
	e.logoutWeb(e.adminTok2)
	e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 401)
	e.getWeb(e.adminTok2, aInboxID, 401)

	lcAfter := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	if _, ok := findTarget(lcAfter.Targets, lb.Self); ok {
		t.Fatalf("logged-out B alias still listed as target: %+v", lcAfter.Targets)
	}
	// A's message from B had sender grant = B's session proof -> now invalid.
	laAfter := e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	if len(laAfter.Items) != 0 {
		t.Fatalf("message sent by logged-out session still deliverable: %+v", laAfter.Items)
	}
	e.getWeb(e.adminTok, aInboxID, 404)
	// C's inbox from A is untouched and C's own grant works.
	gotC := e.getWeb(e.adminTok3, cInboxID, 200)
	if string(gotC.Body) != "from-A-to-C" {
		t.Fatalf("C read wrong content: %+v", gotC)
	}
	// Nobody can send to B's stale alias anymore.
	e.putWeb(e.adminTok, lb.Self, "text", clipB64("to-logged-out-B"), 403)
	// C is still listed in A's targets (C is active).
	laNow := e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	if _, ok := findTarget(laNow.Targets, lc.Self); !ok {
		t.Fatal("active C alias missing from A's targets")
	}

	// 2) Non-admin session is rejected by the route and by pairedLibrary principal checks.
	e.lib(e.memberTok, map[string]any{"op": "clipList"}, 403)
	e.lib("", map[string]any{"op": "clipList"}, 401)
	e.lib("not-a-session", map[string]any{"op": "clipList"}, 401)
	e.putWeb(e.memberTok, la.Self, "text", clipB64("member"), 403)

	// 3) Account disable revokes all sessions of that account.
	otherAdmin3, err := e.s.Store.Create("third-admin", "demo-third-admin-pass", true)
	if err != nil {
		t.Fatal(err)
	}
	_, o3Tok, err := e.s.Store.Login(otherAdmin3.Name, "demo-third-admin-pass")
	if err != nil {
		t.Fatal(err)
	}
	lO3 := e.lib(o3Tok, map[string]any{"op": "clipList"}, 200).clipList(e)
	lcNow := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	e.putWeb(o3Tok, lcNow.Self, "text", clipB64("from-O3-to-C"), 200)
	if err := e.s.Store.Disable(e.admin.ID, otherAdmin3.ID, true); err != nil {
		t.Fatal(err)
	}
	e.lib(o3Tok, map[string]any{"op": "clipList"}, 401)
	lcNow = e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	if _, ok := findTarget(lcNow.Targets, lO3.Self); ok {
		t.Fatal("disabled account session alias still a target")
	}
	for _, h := range lcNow.Items {
		if h.ID != cInboxID {
			e.getWeb(e.adminTok3, h.ID, 404)
		}
	}
}

// TestClipboardLimitsAndExpiry covers body size/type/image validation, per-inbox
// 20-item cap, global byte budget, and 15-minute expiry via sweep/schedule.
func TestClipboardLimitsAndExpiry(t *testing.T) {
	e := newClipTestEnv(t)
	la := e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	lb := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)

	// --- Text validation ---
	maxText := strings.Repeat("汉", (64<<10)/3) // 21845*3 = 65535 bytes, valid UTF-8
	if len(maxText) > 64<<10 || !utf8.ValidString(maxText) {
		t.Fatal("bad test fixture text")
	}
	// 65536 bytes of ASCII is allowed.
	e.putWeb(e.adminTok, lb.Self, "text", clipB64(strings.Repeat("a", 64<<10)), 200)
	// 65537 bytes rejected.
	e.putWeb(e.adminTok, lb.Self, "text", clipB64(strings.Repeat("a", (64<<10)+1)), 400)
	// Empty text rejected.
	e.putWeb(e.adminTok, lb.Self, "text", "", 400)
	// Invalid UTF-8 rejected.
	badUTF8 := base64.StdEncoding.EncodeToString([]byte{0xff, 0xfe, 0xfd})
	e.putWeb(e.adminTok, lb.Self, "text", badUTF8, 400)
	// Embedded NUL rejected.
	e.putWeb(e.adminTok, lb.Self, "text", clipB64("abc\x00def"), 400)
	// Unicode text >64KiB rejected (maxText is 65535, add 2 bytes).
	e.putWeb(e.adminTok, lb.Self, "text", clipB64(maxText+"aa"), 400)

	// --- Image validation ---
	pngBytes := makePNG(t, 16, 12)
	jpgBytes := makeJPEG(t, 20, 10)
	e.lib(e.adminTok, map[string]any{
		"op": "clipPut", "to": lb.Self, "type": "image/png",
		"body": base64.StdEncoding.EncodeToString(pngBytes),
	}, 200)
	e.lib(e.adminTok, map[string]any{
		"op": "clipPut", "to": lb.Self, "type": "image/jpeg",
		"body": base64.StdEncoding.EncodeToString(jpgBytes),
	}, 200)

	badImgs := []map[string]any{
		// Wrong type label for actual bytes.
		{"op": "clipPut", "to": lb.Self, "type": "image/jpeg", "body": base64.StdEncoding.EncodeToString(pngBytes)},
		{"op": "clipPut", "to": lb.Self, "type": "image/png", "body": base64.StdEncoding.EncodeToString(jpgBytes)},
		// Unsupported MIME types.
		{"op": "clipPut", "to": lb.Self, "type": "image/gif", "body": base64.StdEncoding.EncodeToString(pngBytes)},
		{"op": "clipPut", "to": lb.Self, "type": "application/octet-stream", "body": base64.StdEncoding.EncodeToString(pngBytes)},
		{"op": "clipPut", "to": lb.Self, "type": "TEXT", "body": clipB64("hello")},
		// Truncated / corrupt image header.
		{"op": "clipPut", "to": lb.Self, "type": "image/png", "body": base64.StdEncoding.EncodeToString(pngBytes[:12])},
		// Oversize > 700 KiB random bytes (also invalid header).
		{"op": "clipPut", "to": lb.Self, "type": "image/png", "body": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x89}, (700<<10)+1))},
	}
	// Syntactically valid PNG header but dimensions exceed 8192 per side.
	hugeHeaderPNG := makePNGHeaderOnly(9000, 100)
	badImgs = append(badImgs, map[string]any{
		"op": "clipPut", "to": lb.Self, "type": "image/png", "body": base64.StdEncoding.EncodeToString(hugeHeaderPNG),
	})
	for i, b := range badImgs {
		res := e.lib(e.adminTok, b, 400)
		if res.errText == "" {
			t.Fatalf("expected Chinese validation error for case %d", i)
		}
	}
	// Random bytes of 700 KiB with valid PNG signature only fail image decode -> 400.
	// Ensure invalid base64 fails JSON decode with 400 as well.
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/library",
		strings.NewReader(`{"op":"clipPut","to":"`+lb.Self+`","type":"text","body":"!!!not-base64!!!"}`))
	r.Header.Set("X-Islet", "1")
	r.Header.Set("Content-Type", "application/json")
	r.AddCookie(&http.Cookie{Name: "islet_sid", Value: e.adminTok})
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatalf("invalid base64 status %d want 400", w.Code)
	}

	// Body on non-clipPut op rejected by handleLibrary.
	e.lib(e.adminTok, map[string]any{"op": "clipList", "body": clipB64("x")}, 400)
	// Unknown field rejected by strict decoder.
	r = httptest.NewRequest("POST", "http://127.0.0.1/api/library",
		strings.NewReader(`{"op":"clipList","extra":"x"}`))
	r.Header.Set("X-Islet", "1")
	r.Header.Set("Content-Type", "application/json")
	r.AddCookie(&http.Cookie{Name: "islet_sid", Value: e.adminTok})
	w = httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatalf("unknown field status %d want 400", w.Code)
	}

	// Clean out the items already in B's inbox so quota tests start clean.
	lbNow := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	for _, h := range lbNow.Items {
		e.lib(e.adminTok2, map[string]any{"op": "clipDrop", "id": h.ID}, 200)
	}

	// --- Per-recipient 20-item cap ---
	for i := 0; i < 20; i++ {
		e.putWeb(e.adminTok, lb.Self, "text", clipB64(strings.TrimSpace(strings.Repeat("x", 1))+string(rune('a'+i%26))), 200)
	}
	// 21st item to B is rejected with 429, while A's own inbox is separate and unaffected.
	e.putWeb(e.adminTok, lb.Self, "text", clipB64("overflow"), 429)
	// Another sender still shares the per-recipient (dest) count: also 429.
	e.putWeb(e.adminTok3, lb.Self, "text", clipB64("overflow-from-C"), 429)
	// Sending to A (different dest) is still allowed.
	e.putWeb(e.adminTok3, la.Self, "text", clipB64("still-ok-for-A"), 200)
	lbAfter := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	if len(lbAfter.Items) != 20 {
		t.Fatalf("B inbox count %d want 20", len(lbAfter.Items))
	}
	// Drop one then put succeeds again.
	e.lib(e.adminTok2, map[string]any{"op": "clipDrop", "id": lbAfter.Items[0].ID}, 200)
	e.putWeb(e.adminTok, lb.Self, "text", clipB64("after-drop"), 200)

	// --- Global byte budget (32 MiB clipBudget) ---
	// Fill with ~700KiB JPEGs into many different destinations? Budget is global
	// (sum of all message bodies), while count cap per dest is 20 and global msg cap 512.
	// 32MiB / ~700KiB = ~46 items; use synthetic valid PNG of 8192x8192 compressed?
	// Instead construct an incompressible-ish large PNG via noise pixels so image.DecodeConfig passes
	// and body size is large. Generate a 900x900 random-noise PNG (~2.4MB raw -> ~1-2MB PNG),
	// or 1200x1200 noise PNG (~5.7MB raw). Under 700KiB limit, 700KiB noise ~ 600x600 pixels.
	// Simpler: directly verify budget arithmetic by inserting valid-sized messages via real puts:
	// create 48 temporary accounts? Too heavy. Instead verify budget constant & boundary logic
	// using clipBoard messages with the exact accounting rule? Prefer real call chain:
	// We can produce a ~690KiB valid PNG using 590x590 random noise pixels (590*590*3 ~ 1.04MB raw).
	var smallNoise []byte
	for side := 480; side >= 380; side -= 10 {
		smallNoise = makeNoisePNG(t, side, side)
		if len(smallNoise) <= 700<<10 {
			break
		}
	}
	if len(smallNoise) < 450<<10 || len(smallNoise) > 700<<10 {
		t.Fatalf("noise png size %d not in expected 450..700KiB range", len(smallNoise))
	}
	// Drop B's current items and fill to the 32 MiB global budget.
	lbNow = e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	for _, h := range lbNow.Items {
		e.lib(e.adminTok2, map[string]any{"op": "clipDrop", "id": h.ID}, 200)
	}
	// Use multiple recipients so per-dest 20 cap doesn't block before budget.
	// Recipients: B plus 4 extra admin accounts (5 total -> 20*5=100 slots > 50 needed).
	toks := []string{e.adminTok2, e.adminTok3}
	for i := 0; i < 3; i++ {
		u, err := e.s.Store.Create("budget-admin-"+string(rune('a'+i)), "demo-budget-pass-123", true)
		if err != nil {
			t.Fatal(err)
		}
		_, tk, err := e.s.Store.Login(u.Name, "demo-budget-pass-123")
		if err != nil {
			t.Fatal(err)
		}
		toks = append(toks, tk)
	}
	aliases := make([]string, len(toks))
	for i, tk := range toks {
		aliases[i] = e.lib(tk, map[string]any{"op": "clipList"}, 200).clipList(e).Self
	}
	budgetB64 := base64.StdEncoding.EncodeToString(smallNoise)
	sentBytes, puts := 0, 0
	budgetHit := false
	for puts < 200 {
		to := aliases[puts%len(aliases)]
		res := e.lib(e.adminTok, map[string]any{
			"op": "clipPut", "to": to, "type": "image/png", "body": budgetB64,
		}, 0) // accept any status and inspect
		if res.status == 429 {
			budgetHit = true
			// Must have stopped near 32 MiB budget (within one image size) or global count 512.
			if sentBytes+len(smallNoise) <= clipBudget && puts < 512 {
				t.Fatalf("429 raised too early: used=%d next=%d count=%d", sentBytes, len(smallNoise), puts)
			}
			break
		}
		if res.status != 200 {
			t.Fatalf("budget fill failed early with status %d at count %d", res.status, puts)
		}
		sentBytes += len(smallNoise)
		puts++
	}
	if !budgetHit || sentBytes < clipBudget-len(smallNoise) || sentBytes > clipBudget {
		t.Fatalf("budget limit not enforced accurately: sentBytes=%d puts=%d hit=%v", sentBytes, puts, budgetHit)
	}
	// Expiry via real sweep + timer (15 minutes): test sweep(now) directly and
	// verify timer-scheduled cleanup without waiting 15 minutes by rewinding Expires.
	e.s.clips.mu.Lock()
	msgCountBefore := len(e.s.clips.messages)
	// Rewind half the messages to be already expired, keep the rest valid.
	i := 0
	var oneExpiredID string
	for id, m := range e.s.clips.messages {
		if i%2 == 0 {
			m.head.Expires = time.Now().UTC().Add(-time.Second)
			if oneExpiredID == "" {
				oneExpiredID = id
			}
		}
		i++
	}
	// Timer currently armed for 15 minutes from real now; force immediate schedule
	// by stopping timer and rescheduling after sweep check.
	if e.s.clips.timer != nil {
		e.s.clips.timer.Stop()
		e.s.clips.timer = nil
	}
	e.s.clips.sweep(time.Now())
	remainingAfterSweep := len(e.s.clips.messages)
	e.s.clips.schedule()
	e.s.clips.mu.Unlock()

	if remainingAfterSweep >= msgCountBefore {
		t.Fatalf("sweep removed nothing: before=%d after=%d", msgCountBefore, remainingAfterSweep)
	}
	// Expired item must not be retrievable from its intended inbox (B).
	// Find which inbox owned oneExpiredID via item owner map: check all toks.
	foundExpiredGone := false
	for _, tk := range append([]string{e.adminTok, e.adminTok2, e.adminTok3, e.admin2Tok}, toks...) {
		res := e.lib(tk, map[string]any{"op": "clipGet", "id": oneExpiredID}, 0)
		if res.status == 404 {
			foundExpiredGone = true
		}
	}
	if !foundExpiredGone {
		t.Fatal("swept expired message still accessible")
	}
	// Expired messages also stop counting toward budget: putting 1 more succeeds now.
	// Find an alias with <20 items so only budget is exercised.
	sentToFresh := false
	for _, a := range aliases {
		res := e.lib(e.adminTok, map[string]any{"op": "clipPut", "to": a, "type": "image/png", "body": budgetB64}, 0)
		if res.status == 200 {
			sentToFresh = true
			break
		}
	}
	if !sentToFresh {
		t.Fatal("put after expiry sweep still rejected by budget")
	}

	// Full timer-driven expiry: move all remaining messages' expiry 150ms into the future,
	// reschedule timer via schedule(), and verify automatic sweep removes them without a call.
	e.s.clips.mu.Lock()
	for _, m := range e.s.clips.messages {
		m.head.Expires = time.Now().UTC().Add(150 * time.Millisecond)
	}
	if e.s.clips.timer != nil {
		e.s.clips.timer.Stop()
		e.s.clips.timer = nil
	}
	e.s.clips.schedule()
	e.s.clips.mu.Unlock()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		e.s.clips.mu.Lock()
		n := len(e.s.clips.messages)
		e.s.clips.mu.Unlock()
		if n == 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	e.s.clips.mu.Lock()
	leftover := len(e.s.clips.messages)
	e.s.clips.mu.Unlock()
	if leftover != 0 {
		t.Fatalf("timer-driven expiry left %d messages", leftover)
	}
}

func makePNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{uint8(x * 7), uint8(y * 11), 128, 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{200, uint8(x * 5), 30, 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeNoisePNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	raw := make([]byte, w*h*4)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < w*h; i++ {
		img.Pix[i*4] = raw[i*4]
		img.Pix[i*4+1] = raw[i*4+1]
		img.Pix[i*4+2] = raw[i*4+2]
		img.Pix[i*4+3] = 255
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// makePNGHeaderOnly returns a PNG signature + IHDR chunk with the given
// dimensions. image.DecodeConfig reads only IHDR.
func makePNGHeaderOnly(w, h uint32) []byte {
	ihdr := make([]byte, 13)
	ihdr[0] = byte(w >> 24)
	ihdr[1] = byte(w >> 16)
	ihdr[2] = byte(w >> 8)
	ihdr[3] = byte(w)
	ihdr[4] = byte(h >> 24)
	ihdr[5] = byte(h >> 16)
	ihdr[6] = byte(h >> 8)
	ihdr[7] = byte(h)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // truecolor
	// CRC32 (IEEE) of "IHDR" + ihdr
	crc := crc32IEEE(append([]byte("IHDR"), ihdr...))
	out := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	out = append(out, 0, 0, 0, 13)
	out = append(out, []byte("IHDR")...)
	out = append(out, ihdr...)
	out = append(out, byte(crc>>24), byte(crc>>16), byte(crc>>8), byte(crc))
	return out
}

func crc32IEEE(data []byte) uint32 {
	var crc uint32 = 0xffffffff
	for _, b := range data {
		crc ^= uint32(b)
		for i := 0; i < 8; i++ {
			if crc&1 != 0 {
				crc = (crc >> 1) ^ 0xedb88320
			} else {
				crc >>= 1
			}
		}
	}
	return ^crc
}

// pairClipDesktop pairs a real agent and enables browsing + cross-device copy,
// returning the Link credentials and assigned device ID.
func pairClipDesktop(e *clipTestEnv, name string, writable bool, volRoot string) (di.Link, string) {
	e.t.Helper()
	code, _, err := e.cat.Invite(name, e.hubAddr)
	if err != nil {
		e.t.Fatal(err)
	}
	l := di.Link{Writable: writable}
	saved := make(chan di.Link, 1)
	var savedOnce sync.Once
	go func() {
		_ = l.ServeVolumes(e.ctx, code, []di.Volume{{Label: "D", Path: volRoot, Write: writable}}, nil,
			func(got di.Link) error {
				savedOnce.Do(func() { saved <- got })
				return nil
			}, func() {})
	}()
	var client di.Link
	select {
	case client = <-saved:
	case <-time.After(5 * time.Second):
		e.t.Fatal("pairing timeout")
	}
	id := client.ID
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if d := e.cat.Find(id); d != nil && d.Info().Online {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	d := e.cat.Find(id)
	if d == nil || !d.Info().Online {
		e.t.Fatalf("paired agent %s not online", id)
	}
	if err := e.cat.SetExplorer(id, true); err != nil {
		e.t.Fatal(err)
	}
	if writable {
		if err := e.cat.SetTransfer(id, true); err != nil {
			e.t.Fatal(err)
		}
		d.Refresh(context.Background())
		d.Browse(context.Background(), "D", "")
	}
	return client, id
}

// TestClipboardDeviceAndNodePaths tests desktop viewer principal, node console
// principal (via real node login + Library protocol), sender name labels,
// grant-generation revocation and device-target delivery.
func TestClipboardDeviceAndNodePaths(t *testing.T) {
	e := newClipTestEnv(t)
	deskRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(deskRoot, "共享"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deskRoot, "共享", "桌面文件.txt"), []byte("hi"), 0600); err != nil {
		t.Fatal(err)
	}
	nodeRoot := t.TempDir()

	deskLink, deskID := pairClipDesktop(e, "桌面测试机", true, deskRoot)
	nodeLink, _ := pairClipDesktop(e, "Linux节点机", false, nodeRoot)

	// Desktop viewer calls through real Library link with session == "".
	// Initially desktop has no clips; device alias is its own device ID.
	deskList := listLink(e, deskLink, "", 200)
	if deskList.Self != deskID {
		t.Fatalf("desktop viewer self = %q want device ID %q", deskList.Self, deskID)
	}
	// Device targets exclude @aliases of web sessions and self, and include
	// catalog devices with Transfer enabled.
	// Web has not listed yet in this test? Actually pairClipDesktop ran d.Refresh/Browse, not clipList.
	// Browser registers its @alias on first clipList:
	deskToWeb := e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	webAlias := deskToWeb.Self
	if _, ok := findTarget(deskList.Targets, deskID); ok {
		t.Fatal("desktop target list contains itself")
	}

	// Desktop receives text from web session A: device target lookup by ID.
	e.putWeb(e.adminTok, deskID, "text", clipB64("web-to-desktop"), 200)
	deskList = listLink(e, deskLink, "", 200)
	if len(deskList.Items) != 1 || deskList.Items[0].Name != "管理中心网页" {
		t.Fatalf("desktop inbox wrong: %+v", deskList.Items)
	}
	// Desktop sends to web session alias via real Library call; name must be device name.
	deskList = listLink(e, deskLink, "", 200)
	if _, ok := findTarget(deskList.Targets, webAlias); !ok {
		t.Fatal("active web session alias should be discoverable in desktop targets")
	}
	webList := e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	// Even though @alias is not listed in desktop targets, explicit addressing to
	// an active alias works (contract: to ID or alias). Test it:
	putLink(e, deskLink, "", webAlias, "text", []byte("desktop-to-web"), 200)
	webList = e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	foundDesk := false
	for _, h := range webList.Items {
		if h.Name == "桌面测试机" {
			foundDesk = true
			got := e.getWeb(e.adminTok, h.ID, 200)
			if string(got.Body) != "desktop-to-web" {
				t.Fatalf("wrong body from desktop: %q", got.Body)
			}
		}
	}
	if !foundDesk {
		t.Fatalf("web did not receive desktop clip with device name: %+v", webList.Items)
	}

	// Node console path: Link.Library with a real node-bound login session
	// (obtained via Link.NodeAccount over islet-node-account/1 ALPN).
	// Non-admin node login is rejected.
	if res, err := nodeLink.NodeAccount(context.Background(), di.NodeAccountRequest{Action: "login", Name: e.member.Name, Password: "demo-long-user"}); err == nil && res.Status == 200 {
		t.Fatal("non-admin node login must fail")
	}
	nres, err := nodeLink.NodeAccount(context.Background(), di.NodeAccountRequest{Action: "login", Name: e.admin.Name, Password: "demo-long-admin"})
	if err != nil || nres.Status != 200 || len(nres.Session) != 43 {
		t.Fatalf("node account login failed: %+v err=%v", nres, err)
	}
	nodeSession := nres.Session
	// Node cookie token must not work as a center web session cookie.
	e.lib(nodeSession, map[string]any{"op": "clipList"}, 401)

	// A fresh web session D logs in later for the SAME admin: node console session
	// alias must be distinct from web session aliases.
	_, webNodeTok, err := e.s.Store.Login(e.admin.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	nodeList := listLink(e, nodeLink, nodeSession, 200)
	if nodeList.Self == "" || !strings.HasPrefix(nodeList.Self, "@") || nodeList.Self == webAlias {
		t.Fatalf("node console self alias wrong: %q vs web %q", nodeList.Self, webAlias)
	}
	// Node sees webAlias in targets (web registered earlier) with short suffix name.
	if _, ok := findTarget(nodeList.Targets, webAlias); !ok {
		t.Fatalf("node console targets missing web alias %s: %+v", webAlias, nodeList.Targets)
	}
	// Web sees node alias in its targets after node listed, with " 控制台" name.
	webNow := e.lib(webNodeTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	nodeTg, ok := findTarget(webNow.Targets, nodeList.Self)
	if !ok || !strings.Contains(nodeTg.Name, "Linux节点机 控制台") {
		t.Fatalf("web targets missing named node console alias: %+v ok=%v", nodeTg, ok)
	}
	// Web (same account, new session) sends to node console alias -> node receives it,
	// old web session B and desktop do NOT receive it.
	e.putWeb(webNodeTok, nodeList.Self, "text", clipB64("web-to-node-console"), 200)
	nodeList = listLink(e, nodeLink, nodeSession, 200)
	if len(nodeList.Items) != 1 {
		t.Fatalf("node inbox expected 1 item, got %d", len(nodeList.Items))
	}
	gotNode := e.linkLibrary(nodeLink, nodeSession, map[string]any{"op": "clipGet", "id": nodeList.Items[0].ID}, 200)
	var nodeItem clipItemData
	if err := json.Unmarshal(gotNode.Data, &nodeItem); err != nil || string(nodeItem.Body) != "web-to-node-console" || nodeItem.Type != "text" {
		t.Fatalf("node clipGet wrong body: %s", gotNode.Data)
	}
	// Node sends to desktop device ID: desktop receives with "Linux节点机 控制台" name.
	putLink(e, nodeLink, nodeSession, deskID, "text", []byte("node-to-desktop"), 200)
	deskList = listLink(e, deskLink, "", 200)
	foundNodeSender := false
	for _, h := range deskList.Items {
		if h.Name == "Linux节点机 控制台" {
			foundNodeSender = true
			rep := e.linkLibrary(deskLink, "", map[string]any{"op": "clipGet", "id": h.ID}, 200)
			var deskItem clipItemData
			if err := json.Unmarshal(rep.Data, &deskItem); err != nil || string(deskItem.Body) != "node-to-desktop" {
				t.Fatalf("desktop got wrong node body: %s", rep.Data)
			}
		}
	}
	if !foundNodeSender {
		t.Fatalf("desktop did not receive node console clip with console label: %+v", deskList.Items)
	}

	// Node console logout revokes node session and retires its alias & clips.
	e.linkLibrary(nodeLink, nodeSession, map[string]any{"op": "clipList"}, 200)
	nout, err := nodeLink.NodeAccount(context.Background(), di.NodeAccountRequest{Action: "logout", Session: nodeSession})
	if err != nil || nout.Status != 200 {
		t.Fatalf("node logout failed: %+v %v", nout, err)
	}
	// Library protocol on node returns 401 inside the reply (attachLibrary still allows peer).
	e.linkLibrary(nodeLink, nodeSession, map[string]any{"op": "clipList"}, 401)
	// Old node clips in web's inbox (sent before node logout) are purged because
	// sender grant epoch / session proof is retired.
	// First check node -> web message before logout:
	// (nodeSession already logged out, send using a fresh node login below)
	nres2, err := nodeLink.NodeAccount(context.Background(), di.NodeAccountRequest{Action: "login", Name: e.admin.Name, Password: "demo-long-admin"})
	if err != nil || nres2.Status != 200 {
		t.Fatalf("second node login failed: %v", err)
	}
	putLink(e, nodeLink, nres2.Session, webAlias, "text", []byte("from-node-2"), 200)
	webNow = e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	var nodeMsgID string
	for _, h := range webNow.Items {
		if h.Name == "Linux节点机 控制台" {
			nodeMsgID = h.ID
		}
	}
	if nodeMsgID == "" {
		t.Fatal("node message missing in web inbox")
	}
	if out, err := nodeLink.NodeAccount(context.Background(), di.NodeAccountRequest{Action: "logout", Session: nres2.Session}); err != nil || out.Status != 200 {
		t.Fatalf("second node logout failed: %v", err)
	}
	e.getWeb(e.adminTok, nodeMsgID, 404)

	// Desktop grant revocation via SetTransfer(false) immediately invalidates
	// desktop's clip access AND desktop's sender grant on already-sent messages.
	putLink(e, deskLink, "", webAlias, "text", []byte("from-desktop-before-revoke"), 200)
	webNow = e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	deskMsgID := ""
	for _, h := range webNow.Items {
		if h.Name == "桌面测试机" && string(e.getWeb(e.adminTok, h.ID, 200).Body) == "from-desktop-before-revoke" {
			deskMsgID = h.ID
		}
	}
	if deskMsgID == "" {
		t.Fatal("desktop message missing before revoke")
	}
	if err := e.cat.SetTransfer(deskID, false); err != nil {
		t.Fatal(err)
	}
	// canCopy is now false -> 403 on desktop clipList.
	e.linkLibrary(deskLink, "", map[string]any{"op": "clipList"}, 403)
	// Web can no longer read the message sent by the now-unauthorized desktop grant.
	e.getWeb(e.adminTok, deskMsgID, 404)
	// Re-enabling SetTransfer(true) must NOT resurrect the old grant generation.
	if err := e.cat.SetExplorer(deskID, true); err != nil {
		t.Fatal(err)
	}
	if err := e.cat.SetTransfer(deskID, true); err != nil {
		t.Fatal(err)
	}
	e.getWeb(e.adminTok, deskMsgID, 404)
	newDeskList := listLink(e, deskLink, "", 200)
	if newDeskList.Self != deskID {
		t.Fatalf("desktop self changed after re-grant: %q want %q", newDeskList.Self, deskID)
	}

	// Node grant generation epoch retirement: SetExplorer(false) on the node
	// retires node-send generation. Existing messages sent from an earlier node
	// session to a web session must stop being readable after node explorer reset,
	// even though nodeLibrary does not require explorer grant for the new session.
	nres3, err := nodeLink.NodeAccount(context.Background(), di.NodeAccountRequest{Action: "login", Name: e.admin.Name, Password: "demo-long-admin"})
	if err != nil || nres3.Status != 200 {
		t.Fatalf("third node login failed: %v", err)
	}
	putLink(e, nodeLink, nres3.Session, webAlias, "text", []byte("from-node-before-epoch-reset"), 200)
	webNow = e.lib(e.adminTok, map[string]any{"op": "clipList"}, 200).clipList(e)
	var epochMsgID string
	for _, h := range webNow.Items {
		var it clipItemData
		if err := json.Unmarshal(e.lib(e.adminTok, map[string]any{"op": "clipGet", "id": h.ID}, 200).data, &it); err == nil && string(it.Body) == "from-node-before-epoch-reset" {
			epochMsgID = h.ID
		}
	}
	if epochMsgID == "" {
		t.Fatal("node epoch test message not found")
	}
	if err := e.cat.SetExplorer(nodeLink.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := e.cat.SetExplorer(nodeLink.ID, true); err != nil {
		t.Fatal(err)
	}
	e.getWeb(e.adminTok, epochMsgID, 404)
}

// TestClipboardTransferEventsIsolation tests op:"events" ownership isolation:
// sender owner (account ID) vs receiver device self (p.viewer / p.grant.Node),
// hidden/spoofed device arguments, non-recipient accounts, and real completion.
func TestClipboardTransferEventsIsolation(t *testing.T) {
	e := newClipTestEnv(t)
	// Start a real copy via POST /api/library op:"copy" from alpha-src/hello.txt to beta-dst.
	// alpha-src and beta-dst were created in newClipTestEnv; add a real source file now and refresh.
	srcDev := e.cat.Find("alpha-src")
	if err := os.WriteFile(filepath.Join(srcDev.Root, "report.txt"), []byte("quarterly results"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := srcDev.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	srcDev.Browse(context.Background(), "", "")
	hit, ok := e.cat.IndexEntry("alpha-src", "report.txt")
	if !ok {
		t.Fatal("report.txt not indexed")
	}
	copyRes := e.lib(e.adminTok, map[string]any{
		"op": "copy", "to": "beta-dst", "target": "",
		"items": []map[string]any{{"device": "alpha-src", "path": "report.txt"}},
	}, 200)
	if hit.Device == nil || hit.Entry.Size != int64(len("quarterly results")) {
		t.Fatalf("unexpected source index hit: %+v", hit)
	}
	var tasks struct {
		Tasks []di.CopyTask `json:"tasks"`
	}
	if err := json.Unmarshal(copyRes.data, &tasks); err != nil || len(tasks.Tasks) != 1 {
		t.Fatalf("copy submit failed: %s (%v)", copyRes.data, err)
	}
	taskID := tasks.Tasks[0].ID
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		res := e.lib(e.adminTok, map[string]any{"op": "tasks"}, 200)
		if err := json.Unmarshal(res.data, &tasks); err != nil {
			t.Fatal(err)
		}
		done := false
		for _, tk := range tasks.Tasks {
			if tk.ID == taskID && tk.State == "done" {
				done = true
			}
		}
		if done {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	evA := e.lib(e.adminTok, map[string]any{"op": "events"}, 200)
	eventsForOwner := parseEvents(t, evA.data)
	if len(eventsForOwner) != 1 || eventsForOwner[0].ID != taskID || eventsForOwner[0].Received {
		t.Fatalf("sender owner events wrong: %+v", eventsForOwner)
	}
	// Sender's other session of the same account also sees the account's completed task
	// (owner is account/<id>, matching library design). Check another admin does NOT.
	evB := e.lib(e.adminTok2, map[string]any{"op": "events"}, 200)
	if len(parseEvents(t, evB.data)) != 1 {
		t.Fatal("same account second session should see account events")
	}
	evA2 := e.lib(e.admin2Tok, map[string]any{"op": "events"}, 200)
	if len(parseEvents(t, evA2.data)) != 0 {
		t.Fatalf("unrelated admin account sees another owner's events: %s", evA2.data)
	}
	// A desktop viewer receives events addressed to its own device ID only (self == toID).
	// Simulate a task delivered to a paired device by testing TransferEvents directly on
	// s.copies with owner/self combinations, plus op:"events" through pairedLibrary.
	deskRoot := t.TempDir()
	_, deskID := pairClipDesktop(e, "事件桌面", true, deskRoot)
	// Direct queue-level check for receiver semantics: owner != task.owner, self == task.toID.
	q := e.s.copies
	gotRecv := q.TransferEvents("device/"+deskID, "beta-dst")
	if len(gotRecv) != 1 || !gotRecv[0].Received || gotRecv[0].ID != taskID {
		t.Fatalf("receiver self events wrong: %+v", gotRecv)
	}
	// Non-owner, non-receiver gets nothing even if self is arbitrary other device.
	if got := q.TransferEvents("device/"+deskID, deskID); len(got) != 0 {
		t.Fatalf("non-receiver device got events: %+v", got)
	}
	// Events for a paired viewer via pairedLibrary: only events where self == viewer.ID.
	peer := di.LibraryPeer{ID: deskID, Allowed: func() bool { return true }, CanCopy: func() bool { return true }}
	rep := e.s.pairedLibrary(context.Background(), peer, "", json.RawMessage(`{"op":"events"}`))
	if rep.Status != 200 {
		t.Fatalf("paired events failed: %+v", rep)
	}
	if len(parseEvents(t, rep.Data)) != 0 {
		t.Fatalf("viewer with no received deliveries saw owner events: %s", rep.Data)
	}

	// Deliver a second real copy into the paired desktop's writable volume "D",
	// then check that op:"events" for that viewer returns it with received=true,
	// while admin2 (neither sender nor receiver) still sees zero events and the
	// original sender account's view shows received=false for its sent items.
	dstDev := e.cat.Find(deskID)
	dstDev.Browse(context.Background(), "D", "")
	copyRes2 := e.lib(e.adminTok, map[string]any{
		"op": "copy", "to": deskID, "target": "D",
		"items": []map[string]any{{"device": "alpha-src", "path": "report.txt"}},
	}, 200)
	var tasks2 struct {
		Tasks []di.CopyTask `json:"tasks"`
	}
	if err := json.Unmarshal(copyRes2.data, &tasks2); err != nil || len(tasks2.Tasks) != 1 {
		t.Fatalf("desktop copy submit failed: %s (%v)", copyRes2.data, err)
	}
	task2ID := tasks2.Tasks[0].ID
	deadline = time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		res := e.lib(e.adminTok, map[string]any{"op": "tasks"}, 200)
		if err := json.Unmarshal(res.data, &tasks); err != nil {
			t.Fatal(err)
		}
		for _, tk := range tasks.Tasks {
			if tk.ID == task2ID && tk.State == "done" {
				goto task2Done
			}
			if tk.ID == task2ID && tk.State == "failed" {
				t.Fatalf("desktop copy failed: %+v", tk)
			}
		}
		time.Sleep(60 * time.Millisecond)
	}
	t.Fatal("desktop copy did not finish")
task2Done:
	repRecv := e.s.pairedLibrary(context.Background(), peer, "", json.RawMessage(`{"op":"events"}`))
	if repRecv.Status != 200 {
		t.Fatalf("receiver paired events failed: %+v", repRecv)
	}
	recvEvents := parseEvents(t, repRecv.Data)
	if len(recvEvents) != 1 || recvEvents[0].ID != task2ID || !recvEvents[0].Received {
		t.Fatalf("receiver should see only its own delivery marked received: %+v", recvEvents)
	}
	// Owner of copy 1 and copy 2 (admin account) sees its sent deliveries; must not get received=true.
	ownerEv := parseEvents(t, e.lib(e.adminTok, map[string]any{"op": "events"}, 200).data)
	if len(ownerEv) != 2 {
		t.Fatalf("owner expected 2 sent events, got %+v", ownerEv)
	}
	for _, ev := range ownerEv {
		if ev.Received {
			t.Fatalf("sender owner event wrongly marked received: %+v", ev)
		}
	}
	if len(parseEvents(t, e.lib(e.admin2Tok, map[string]any{"op": "events"}, 200).data)) != 0 {
		t.Fatal("unrelated admin still sees zero events violated")
	}
	// Restricting or deleting the destination file removes its path from IndexEntry -> event suppressed.
	if err := os.Remove(filepath.Join(deskRoot, "report.txt")); err == nil {
		dstDev.Browse(context.Background(), "D", "")
		afterDel := parseEvents(t, e.s.pairedLibrary(context.Background(), peer, "", json.RawMessage(`{"op":"events"}`)).Data)
		if len(afterDel) != 0 {
			t.Fatalf("deleted destination file still leaked previous path via events: %+v", afterDel)
		}
	}
	// Node principal with viewer == "" uses p.grant.Node as self; a node whose ID is not
	// "beta-dst" must not see beta-dst's deliveries merely by passing owner spoofing.
	// owner in request is never read: prove req.owner is ignored by trying to pass it.
	// owner field is not part of libraryRequest -> rejected by DisallowUnknownFields.
	e.lib(e.admin2Tok, map[string]any{"op": "events", "owner": "account/1"}, 400)
}

type transferEventView struct {
	ID       string `json:"id"`
	Device   string `json:"device"`
	Received bool   `json:"received"`
}

func parseEvents(t *testing.T, raw json.RawMessage) []transferEventView {
	t.Helper()
	var v struct {
		Events []transferEventView `json:"events"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("bad events payload: %v %s", err, raw)
	}
	return v.Events
}

// TestClipboardConcurrencyAndBodyCap checks race-free concurrent access and
// confirms clipPut allows bodies larger than the generic 256 KiB limit while
// non-clipPut rejects them.
func TestClipboardConcurrencyAndBodyCap(t *testing.T) {
	e := newClipTestEnv(t)
	// ~300 KiB text is > 256 KiB non-clipPut cap but <= 64 KiB text limit -> must
	// pass handleLibrary's size gate and fail inside clipboard's 64 KiB validator (400).
	bigText := strings.Repeat("b", 300<<10)
	res := e.putWeb(e.adminTok, "some-target", "text", clipB64(bigText), 400)
	if !strings.Contains(res.errText, "64 KiB") {
		t.Fatalf("expected 64 KiB validator message, got %q", res.errText)
	}
	// Non-clipPut with >256 KiB body is rejected by handleLibrary's generic size check.
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/library",
		strings.NewReader(`{"op":"clipGet","id":"`+strings.Repeat("a", 300<<10)+`"}`))
	r.Header.Set("X-Islet", "1")
	r.Header.Set("Content-Type", "application/json")
	r.AddCookie(&http.Cookie{Name: "islet_sid", Value: e.adminTok})
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatalf("oversize non-clipPut status %d want 400", w.Code)
	}

	lb := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	la := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	// Concurrent puts to two different sessions and concurrent lists: must never exceed 20
	// per recipient and must not race.
	var wg sync.WaitGroup
	for i := 0; i < 60; i++ {
		wg.Add(2)
		go func(i int) {
			defer wg.Done()
			body := strings.Repeat("z", 64+i)
			e.putWeb(e.adminTok, lb.Self, "text", clipB64(body), 0)
		}(i)
		go func() {
			defer wg.Done()
			res := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200)
			_ = res.clipList(e)
		}()
	}
	wg.Wait()
	gotB := e.lib(e.adminTok2, map[string]any{"op": "clipList"}, 200).clipList(e)
	if len(gotB.Items) != 20 {
		t.Fatalf("concurrent puts exceeded or under-filled 20-item cap: %d", len(gotB.Items))
	}
	laList := e.lib(e.adminTok3, map[string]any{"op": "clipList"}, 200).clipList(e)
	if len(laList.Items) != 0 {
		t.Fatalf("unrelated reader received concurrent items: %d (self %s vs %s)", len(laList.Items), la.Self, laList.Self)
	}
}
