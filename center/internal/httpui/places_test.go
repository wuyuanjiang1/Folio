package httpui

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"isletdrive.local/core/internal/identity"
	di "isletdrive.local/core/pkg/deviceindex"
)

func placeTempEnv(t *testing.T) string {
	t.Helper()
	// Never touch real disk roots, home directories or existing shares. All
	// data lives under fresh per-test temp dirs; hub listens on 127.0.0.1 only.
	t.Setenv("ISLET_SECURE_COOKIE", "")
	// macOS default TMPDIR is /var/folders/... which AllowedShareRoot rejects
	// ("var" is a protected system root name). Create a fresh non-hidden temp
	// root under the workspace root and clean it up when this test finishes.
	if !di.AllowedShareRoot(os.TempDir()) {
		root := ""
		if wd, err := os.Getwd(); err == nil {
			for cur := wd; ; cur = filepath.Dir(cur) {
				if st, err := os.Stat(filepath.Join(cur, "IsletDrive")); err == nil && st.IsDir() {
					root = cur
					break
				}
				if filepath.Dir(cur) == cur {
					break
				}
			}
		}
		if root == "" {
			wd, err := os.Getwd()
			if err != nil {
				t.Fatal(err)
			}
			root = wd
		}
		base, err := os.MkdirTemp(root, "places-tests-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.RemoveAll(base)
		})
		for _, name := range []string{"TMPDIR", "TMP", "TEMP"} {
			t.Setenv(name, base)
		}
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	t.Setenv("CR_LINK_LISTEN", addr)
	return addr
}

func TestPlacesAccountLifecycleAndNonIOReads(t *testing.T) {
	_ = placeTempEnv(t)
	s, admin, member := emptyServer(t)
	adminB, err := s.Store.Create("管理员乙", "admin-b-pass-123", true)
	if err != nil {
		t.Fatal(err)
	}
	_ = adminB
	dirA := t.TempDir()
	dirB := t.TempDir()
	for _, pair := range [][2]string{{dirA, "dev-a"}, {dirB, "dev-b"}} {
		if err := os.WriteFile(filepath.Join(pair[0], di.Marker), []byte(pair[1]), 0600); err != nil {
			t.Fatal(err)
		}
		for _, sub := range []string{"收件箱", "照片", "只读夹"} {
			if err := os.Mkdir(filepath.Join(pair[0], sub), 0700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(pair[0], "普通文件.txt"), []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(filepath.Join(dirA, "只读夹"), 0555); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(filepath.Join(dirA, "只读夹"), 0700)

	cat, err := di.New(di.Config{
		Cache: t.TempDir(), IntervalSeconds: 60,
		Devices: []di.Source{
			{ID: "dev-a", Name: "资料盘", Root: dirA, Writable: true},
			{ID: "dev-b", Name: "资料盘", Root: dirB, Writable: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	s.Cat = cat
	for _, d := range cat.All() {
		if err := d.Refresh(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	_, adminToken, err := s.Store.Login(admin.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	_, adminBToken, err := s.Store.Login("管理员乙", "admin-b-pass-123")
	if err != nil {
		t.Fatal(err)
	}
	_, memberToken, err := s.Store.Login(member.Name, "demo-long-user")
	if err != nil {
		t.Fatal(err)
	}

	h := s.Handler()
	defer s.Close()
	hex64 := regexp.MustCompile(`^[0-9a-f]{64}$`)

	callHTTP := func(token string, req map[string]any, want int) placesReply {
		t.Helper()
		b, _ := json.Marshal(req)
		r := httptest.NewRequest("POST", "/api/library", bytes.NewReader(b))
		r.Header.Set("X-Islet", "1")
		r.Header.Set("Content-Type", "application/json")
		if token != "" {
			r.AddCookie(&http.Cookie{Name: "islet_sid", Value: token})
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%v: status=%d want=%d body=%s", req, w.Code, want, w.Body.String())
		}
		var out struct {
			Data placesReply
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out.Data
	}

	empty := callHTTP(adminToken, map[string]any{"op": "places"}, 200)
	if empty.Self != "" || !empty.Admin || !empty.CanTransfer || !hex64.MatchString(empty.QueueKey) || empty.Generation != "" || empty.Inboxes == nil || empty.Pins == nil || len(empty.Pins) != 0 {
		t.Fatalf("unexpected initial admin places: %+v", empty)
	}
	// queueKey is derived per session proof and is 64 hex without plaintext.
	_, adminToken2, err := s.Store.Login(admin.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	admin2 := callHTTP(adminToken2, map[string]any{"op": "places"}, 200)
	if admin2.QueueKey == empty.QueueKey || !hex64.MatchString(admin2.QueueKey) {
		t.Fatal("queueKey not session-scoped")
	}
	// Non-admin accounts are rejected at the /api/library admin boundary.
	callHTTP(memberToken, map[string]any{"op": "places"}, 403)
	adminBView := callHTTP(adminBToken, map[string]any{"op": "places"}, 200)
	if !adminBView.Admin || !hex64.MatchString(adminBView.QueueKey) || adminBView.QueueKey == empty.QueueKey {
		t.Fatalf("second admin view wrong: %+v", adminBView)
	}

	// Invalid inbox/pin targets are rejected with no partial writes.
	for _, tc := range []struct {
		req  map[string]any
		want int
	}{
		{map[string]any{"op": "inbox", "device": "dev-a", "path": "不存在", "enabled": true}, 400},
		{map[string]any{"op": "inbox", "device": "dev-a", "path": "../dev-b", "enabled": true}, 400},
		{map[string]any{"op": "inbox", "device": "dev-a", "path": ".hidden", "enabled": true}, 400},
		{map[string]any{"op": "inbox", "device": "dev-a", "path": "普通文件.txt", "enabled": true}, 400},
		{map[string]any{"op": "inbox", "device": "dev-a", "path": "只读夹", "enabled": true}, 403},
		{map[string]any{"op": "inbox", "device": "missing-device", "path": "收件箱", "enabled": true}, 404},
		{map[string]any{"op": "pin", "device": "dev-a", "path": "照片"}, 400},
		{map[string]any{"op": "pin", "device": "dev-a", "path": "照片", "enabled": true, "owner": "account/99"}, 400},
	} {
		callHTTP(adminToken, tc.req, tc.want)
	}
	afterBad := callHTTP(adminToken, map[string]any{"op": "places"}, 200)
	if len(afterBad.Inboxes) != 0 || len(afterBad.Pins) != 0 {
		t.Fatal("failed validation persisted places")
	}

	// Inbox: one per device; switching replaces the previous path on that device.
	inboxA := callHTTP(adminToken, map[string]any{"op": "inbox", "device": "dev-a", "path": "收件箱", "enabled": true}, 200)
	if len(inboxA.Inboxes) != 1 || inboxA.Inboxes[0].Device != "dev-a" || inboxA.Inboxes[0].Path != "收件箱" ||
		inboxA.Inboxes[0].Title != "收件箱" || inboxA.Inboxes[0].Name != "资料盘" || inboxA.Inboxes[0].Label == "" ||
		!inboxA.Inboxes[0].Online || !inboxA.Inboxes[0].Writable {
		t.Fatalf("inbox not set properly: %+v", inboxA)
	}
	inboxA2 := callHTTP(adminToken, map[string]any{"op": "inbox", "device": "dev-a", "path": "照片", "enabled": true}, 200)
	if len(inboxA2.Inboxes) != 1 || inboxA2.Inboxes[0].Path != "照片" {
		t.Fatalf("second inbox on same device did not replace first: %+v", inboxA2)
	}
	inboxAB := callHTTP(adminToken, map[string]any{"op": "inbox", "device": "dev-b", "path": "收件箱", "enabled": true}, 200)
	if len(inboxAB.Inboxes) != 2 {
		t.Fatal("inbox on device B removed inbox on device A")
	}
	rootInbox := callHTTP(adminToken, map[string]any{"op": "inbox", "device": "dev-b", "path": "", "enabled": true}, 200)
	rootFound := false
	for _, ib := range rootInbox.Inboxes {
		if ib.Device == "dev-b" && ib.Path == "" && ib.Title == "资料盘" {
			rootFound = true
		}
	}
	if !rootFound || len(rootInbox.Inboxes) != 2 {
		t.Fatalf("root inbox title should be device name: %+v", rootInbox.Inboxes)
	}

	// Pins: up to 12, exact disable removes only matching device+path.
	callHTTP(adminToken, map[string]any{"op": "pin", "device": "dev-a", "path": "", "enabled": true}, 200)
	callHTTP(adminToken, map[string]any{"op": "pin", "device": "dev-b", "path": "照片", "enabled": true}, 200)
	dirs := []string{}
	for i := 0; i < 13; i++ {
		name := fmt.Sprintf("%c-目录", 'a'+i)
		dirs = append(dirs, name)
		if err := os.Mkdir(filepath.Join(dirA, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 10; i++ {
		callHTTP(adminToken, map[string]any{"op": "pin", "device": "dev-a", "path": dirs[i], "enabled": true}, 200)
	}
	pinned := callHTTP(adminToken, map[string]any{"op": "places"}, 200)
	if len(pinned.Pins) != 12 {
		t.Fatalf("expected 12 pins got %d", len(pinned.Pins))
	}
	callHTTP(adminToken, map[string]any{"op": "pin", "device": "dev-a", "path": dirs[10], "enabled": true}, 409)
	pinned = callHTTP(adminToken, map[string]any{"op": "pin", "device": "dev-b", "path": "照片", "enabled": false}, 200)
	if len(pinned.Pins) != 11 {
		t.Fatalf("exact disable removed wrong count: %d", len(pinned.Pins))
	}
	adminBView = callHTTP(adminBToken, map[string]any{"op": "pin", "device": "dev-a", "path": "照片", "enabled": true}, 200)
	if len(adminBView.Pins) != 1 || len(callHTTP(adminBToken, map[string]any{"op": "places"}, 200).Pins) != 1 {
		t.Fatal("second admin pin failed")
	}
	if len(callHTTP(adminToken, map[string]any{"op": "places"}, 200).Pins) != 11 {
		t.Fatal("second admin pin leaked into admin A")
	}

	// Non-IO read guarantee: a fresh Catalog loaded while the device root is
	// temporarily unmounted keeps saved pins with online=false and writable=false,
	// and op:places never touches the disk to verify them.
	offlineA := dirA + "-moved"
	if err := os.Rename(dirA, offlineA); err != nil {
		t.Fatal(err)
	}
	coldCache := t.TempDir()
	coldCat, err := di.New(di.Config{Cache: coldCache, IntervalSeconds: 60,
		Devices: []di.Source{{ID: "dev-a", Name: "资料盘", Root: dirA, Writable: true}, {ID: "dev-b", Name: "资料盘", Root: dirB, Writable: true}}})
	if err != nil {
		t.Fatal(err)
	}
	// Refresh the second device so dev-b snapshot exists; dev-a has no cache
	// and its root is unmounted, so it remains offline.
	_ = coldCat.Find("dev-b").Refresh(context.Background())
	sCold := &Server{Store: s.Store, Cat: coldCat}
	pAdmin := principal{owner: accountOwner(admin.ID), allowed: func() bool { return true }, canCopy: func() bool { return true },
		grant: di.DeliveryGrant{Owner: accountOwner(admin.ID), Proof: identity.DeliveryProof("", adminToken)}}
	offReply := sCold.places(context.Background(), pAdmin, libraryRequest{Op: "places"})
	if offReply.Status != 200 {
		t.Fatalf("offline places failed: %+v", offReply)
	}
	var off placesReply
	if err := json.Unmarshal(offReply.Data, &off); err != nil {
		t.Fatal(err)
	}
	if len(off.Pins) != 11 {
		t.Fatalf("offline read pruned places: %d", len(off.Pins))
	}
	for _, p := range off.Pins {
		if p.Device == "dev-a" && (p.Online || p.Writable) {
			t.Fatalf("place on unmounted root reported online/writable: %+v", p)
		}
	}
	// Writing a new pin while the device root is unmounted must fail validation.
	callHTTP(adminToken, map[string]any{"op": "pin", "device": "dev-a", "path": dirs[11], "enabled": true}, 409)
	if err := os.Rename(offlineA, dirA); err != nil {
		t.Fatal(err)
	}
	// The original catalog still holds its in-memory mount state; refresh dev-a
	// and verify entries come back online once remounted.
	for _, d := range cat.All() {
		if d.ID == "dev-a" {
			_ = d.Refresh(context.Background())
		}
	}
	onAgain := callHTTP(adminToken, map[string]any{"op": "places"}, 200)
	for _, p := range onAgain.Pins {
		if p.Device == "dev-a" && !p.Online {
			t.Fatalf("place still offline after mount returned: %+v", p)
		}
	}

	// Rename follow and trash cleanup via RelocateLocations.
	mustRelocate := func(dev, from, dest, to string) {
		t.Helper()
		if err := s.Store.RelocateLocations(dev, from, dest, to); err != nil {
			t.Fatal(err)
		}
	}
	mustRelocate("dev-a", dirs[0], "dev-a", "改名后的目录")
	renamed := callHTTP(adminToken, map[string]any{"op": "places"}, 200)
	found := false
	for _, p := range renamed.Pins {
		if p.Path == "改名后的目录" {
			found = true
		}
	}
	if !found {
		t.Fatal("pin did not follow rename")
	}
	mustRelocate("dev-a", "改名后的目录", "", "")
	trashed := callHTTP(adminToken, map[string]any{"op": "places"}, 200)
	for _, p := range trashed.Pins {
		if p.Path == "改名后的目录" {
			t.Fatal("pin survived trash")
		}
	}
}

func TestPlacesCrossDeviceMoveAndPermissionSwitch(t *testing.T) {
	placeTempEnv(t)
	s, admin, userB := emptyServer(t)
	defer s.Close()
	dirA, dirB := t.TempDir(), t.TempDir()
	for _, p := range [][2]string{{dirA, "move-a"}, {dirB, "move-b"}} {
		if err := os.WriteFile(filepath.Join(p[0], di.Marker), []byte(p[1]), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(filepath.Join(p[0], "inbox"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	cat, err := di.New(di.Config{Cache: t.TempDir(), IntervalSeconds: 60, Devices: []di.Source{
		{ID: "move-a", Name: "盘A", Root: dirA, Writable: true},
		{ID: "move-b", Name: "盘B", Root: dirB, Writable: true},
	}})
	if err != nil {
		t.Fatal(err)
	}
	s.Cat = cat
	for _, d := range cat.All() {
		_ = d.Refresh(context.Background())
	}
	_, adminToken, err := s.Store.Login(admin.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	pA := principal{owner: accountOwner(admin.ID), allowed: func() bool { return true }, canCopy: func() bool { return true },
		grant: di.DeliveryGrant{Owner: accountOwner(admin.ID), Proof: identity.DeliveryProof("", adminToken)}}
	for _, req := range []libraryRequest{
		{Op: "inbox", Device: "move-a", Path: "inbox", Enabled: boolPtr(true)},
		{Op: "pin", Device: "move-a", Path: "inbox", Enabled: boolPtr(true)},
	} {
		if res := s.places(context.Background(), pA, req); res.Status != 200 {
			t.Fatalf("setup failed: %+v", res)
		}
	}
	// Cross-device move removes source device inbox/pin and never transfers it to dest.
	if err := s.Store.RelocateLocations("move-a", "inbox", "move-b", "inbox"); err != nil {
		t.Fatal(err)
	}
	res := s.places(context.Background(), pA, libraryRequest{Op: "places"})
	var rep placesReply
	_ = json.Unmarshal(res.Data, &rep)
	if len(rep.Inboxes) != 0 || len(rep.Pins) != 0 {
		t.Fatalf("cross-device move leaked inbox/pin to destination device: %+v", rep)
	}

	// Permission loss: allowed() returning false returns 401 and never data.
	alive := true
	pB := pA
	pB.allowed = func() bool { return alive }
	alive = false
	if res := s.places(context.Background(), pB, libraryRequest{Op: "places"}); res.Status != 401 {
		t.Fatalf("expected 401 after permission loss, got %+v", res)
	}

	// User switch on the same client connection: account B never sees account A's pins.
	pOwnerB := pA
	pOwnerB.owner = accountOwner(userB.ID)
	pOwnerB.grant = di.DeliveryGrant{Owner: accountOwner(userB.ID), Proof: identity.DeliveryProof("", "other-user-token")}
	// User B is not admin in Store, so DeliverySession fails and Admin=false, no inbox right on other devices.
	if res := s.places(context.Background(), pOwnerB, libraryRequest{Op: "inbox", Device: "move-a", Path: "inbox", Enabled: boolPtr(true)}); res.Status != 403 {
		t.Fatalf("non-admin user B must not set inbox on device: %+v", res)
	}
	// User B pins own place -> owner B isolated from owner A.
	if res := s.places(context.Background(), pOwnerB, libraryRequest{Op: "pin", Device: "move-a", Path: "inbox", Enabled: boolPtr(true)}); res.Status != 200 {
		t.Fatalf("user B pin failed: %+v", res)
	}
	_ = s.places(context.Background(), pA, libraryRequest{Op: "pin", Device: "move-a", Path: "", Enabled: boolPtr(true)})
	resB := s.places(context.Background(), pOwnerB, libraryRequest{Op: "places"})
	var repB placesReply
	_ = json.Unmarshal(resB.Data, &repB)
	if repB.Admin || repB.Self != "" || len(repB.Pins) != 1 || repB.Pins[0].Path != "inbox" || repB.QueueKey == "" || repB.QueueKey == pA.grant.Proof {
		t.Fatalf("user B view wrong or leaked: %+v", repB)
	}
}

func TestPlacesPairedDesktopPermissionsAndGeneration(t *testing.T) {
	hubAddr := placeTempEnv(t)
	// Build an isolated Server directly (emptyServer would create an unused hub
	// first and occupy CR_LINK_LISTEN, causing this test's Invite hub.listen to
	// fail and return connection refused).
	s := &Server{}
	base := t.TempDir()
	st, err := openTestStore(t, filepath.Join(base, "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	s.Store = st
	cfgFile := filepath.Join(base, "devices.json")
	cacheDir := filepath.Join(base, "cache")
	if err := os.WriteFile(cfgFile, []byte(`{"Cache":`+quoteJSON(cacheDir)+`,"IntervalSeconds":60}`), 0600); err != nil {
		t.Fatal(err)
	}
	cat, err := di.Load(cfgFile)
	if err != nil {
		t.Fatal(err)
	}
	s.Cat = cat

	volDir := filepath.Join(base, "agent-share")
	volDirB := filepath.Join(base, "agent-share-B")
	for _, dir := range []string{volDir, volDirB} {
		if err := os.MkdirAll(filepath.Join(dir, "inbox"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(dir, "docs"), 0700); err != nil {
			t.Fatal(err)
		}
	}

	code, agentID, err := cat.Invite("桌面甲", hubAddr)
	if err != nil {
		t.Fatal(err)
	}
	probe, perr := net.DialTimeout("tcp", hubAddr, 2*time.Second)
	if perr != nil {
		t.Fatalf("hub not listening on %s: %v", hubAddr, perr)
	}
	probe.Close()
	link := &di.Link{Writable: true}
	ctxA, cancelA := context.WithCancel(context.Background())
	ready := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() {
		done <- link.ServeVolumes(ctxA, code, []di.Volume{{Label: "共享盘", Path: volDir, Write: true}}, nil, func(di.Link) error { return nil }, func() { ready <- struct{}{} })
	}()
	select {
	case <-ready:
	case <-time.After(5 * time.Second):
		cancelA()
		var derr error
		select {
		case derr = <-done:
		default:
		}
		t.Fatalf("agent did not connect (ServeVolumes returned %v), link=%+v hubAddr=%s", derr, link, hubAddr)
	}
	waitUntil(t, 5*time.Second, func() bool {
		d := cat.Find(agentID)
		return d != nil && d.Info().Online
	})
	agentClosed := false
	t.Cleanup(func() {
		if !agentClosed {
			cancelA()
			<-done
		}
	})

	if err := cat.SetExplorer(agentID, true); err != nil {
		t.Fatal(err)
	}
	peer := di.LibraryPeer{ID: agentID, Allowed: func() bool { return true }, CanCopy: func() bool {
		_, err := cat.DeliveryDeviceGrant(agentID)
		return err == nil
	}}
	callPeer := func(req map[string]any, want int) placesReply {
		t.Helper()
		raw, _ := json.Marshal(req)
		res := s.pairedLibrary(context.Background(), peer, "", raw)
		if res.Status != want {
			t.Fatalf("peer %v -> status %d want %d (%s)", req, res.Status, want, res.Error)
		}
		var out placesReply
		if err := json.Unmarshal(res.Data, &out); err != nil && want == 200 {
			t.Fatal(err)
		}
		return out
	}
	v0 := callPeer(map[string]any{"op": "places"}, 200)
	if v0.Self != agentID || v0.Admin || v0.QueueKey != "" || v0.Generation != "" || v0.CanTransfer {
		t.Fatalf("desktop without transfer permission must not get generation or queueKey: %+v", v0)
	}

	// Enable transfer: generation is 64hex derived from DeliveryDeviceGrant, and rotates on revoke.
	if err := cat.SetTransfer(agentID, true); err != nil {
		t.Fatal(err)
	}
	granted := callPeer(map[string]any{"op": "places"}, 200)
	if !granted.CanTransfer || !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(granted.Generation) || granted.QueueKey != "" {
		t.Fatalf("expected generation and empty queueKey on granted desktop: %+v", granted)
	}
	rawJSON, _ := json.Marshal(granted)
	g0, err := cat.DeliveryDeviceGrant(agentID)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(rawJSON, []byte(g0.Proof)) {
		t.Fatal("raw delivery grant proof leaked in places reply")
	}
	// Desktop can pin any visible device, but can only set inbox on itself.
	callPeer(map[string]any{"op": "inbox", "device": agentID, "path": "共享盘/inbox", "enabled": true}, 200)
	callPeer(map[string]any{"op": "pin", "device": agentID, "path": "共享盘/docs", "enabled": true}, 200)
	callPeer(map[string]any{"op": "inbox", "device": "other-dev", "path": "x", "enabled": true}, 403)

	// Revoke copy permission -> generation disappears; regrant produces a new one, never resurrecting.
	if err := cat.SetTransfer(agentID, false); err != nil {
		t.Fatal(err)
	}
	revoked := callPeer(map[string]any{"op": "places"}, 200)
	if revoked.Generation != "" || revoked.CanTransfer {
		t.Fatalf("revoked desktop still has generation: %+v", revoked)
	}
	if len(revoked.Pins) != 1 || len(revoked.Inboxes) != 1 {
		t.Fatalf("revoking transfer wiped desktop places: %+v", revoked)
	}
	if err := cat.SetTransfer(agentID, true); err != nil {
		t.Fatal(err)
	}
	regranted := callPeer(map[string]any{"op": "places"}, 200)
	if regranted.Generation == "" || regranted.Generation == granted.Generation {
		t.Fatalf("generation resurrected after revoke/regrant: %s -> %s", granted.Generation, regranted.Generation)
	}

	// Rebind the agent to a different share layout that still contains a
	// same-named "共享盘/inbox": old inbox/pin bindings must not attach to it.
	cancelA()
	<-done
	linkID, linkSecret, linkAddr, linkPin := link.ID, link.Secret, link.Address, link.Pin
	linkB := &di.Link{ID: linkID, Secret: linkSecret, Address: linkAddr, Pin: linkPin, Writable: true}
	ctxB, cancelB := context.WithCancel(context.Background())
	readyB := make(chan struct{}, 1)
	doneB := make(chan error, 1)
	volExtra := filepath.Join(base, "agent-extra")
	if err := os.MkdirAll(filepath.Join(volExtra, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	go func() {
		doneB <- linkB.ServeVolumes(ctxB, "", []di.Volume{
			{Label: "共享盘", Path: volDirB, Write: true},
			{Label: "新增卷", Path: volExtra, Write: true},
		}, nil, func(di.Link) error { return nil }, func() { readyB <- struct{}{} })
	}()
	select {
	case <-readyB:
	case err := <-doneB:
		cancelB()
		t.Fatalf("rebound agent exited early: %v", err)
	case <-time.After(5 * time.Second):
		cancelB()
		select {
		case err := <-doneB:
			t.Fatalf("rebound agent did not connect: %v", err)
		default:
			t.Fatal("rebound agent did not connect (still running)")
		}
	}
	t.Cleanup(func() { cancelB() })
	waitUntil(t, 5*time.Second, func() bool { return cat.PlaceBinding(agentID) != "" && cat.Find(agentID).Info().Online })
	time.Sleep(50 * time.Millisecond)
	afterRebind := callPeer(map[string]any{"op": "places"}, 200)
	if len(afterRebind.Inboxes) != 0 || len(afterRebind.Pins) != 0 {
		t.Fatalf("rebound share layout kept stale inbox/pin pointing to same-named dir: %+v", afterRebind)
	}
	if list, _ := s.Store.Places("device/"+agentID, "inbox"); len(list) != 0 {
		t.Fatal("stale rebound inbox still in DB")
	}
	cancelB()
	<-doneB
	agentClosed = true
	// Device removal cleans records.
	if err := cat.RemoveRemote(agentID); err != nil {
		t.Fatal(err)
	}
	if err := s.Store.ForgetDevice(agentID); err != nil {
		t.Fatal(err)
	}
	if list, _ := s.Store.Places("device/"+agentID, "inbox"); len(list) != 0 {
		t.Fatal("ForgetDevice left inbox")
	}
}

func TestPlaceRebindingDoesNotReuseSameNamedFolder(t *testing.T) {
	placeTempEnv(t)
	// Simulate a device binding stored against one share layout, then the
	// catalog is rebound to a different layout (new disk / changed plan).
	s, admin, _ := emptyServer(t)
	defer s.Close()
	adminUser := admin
	dirA := t.TempDir()
	if err := os.WriteFile(filepath.Join(dirA, di.Marker), []byte("rebind-dev"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dirA, "inbox"), 0700); err != nil {
		t.Fatal(err)
	}
	cat, err := di.New(di.Config{
		Cache: t.TempDir(), IntervalSeconds: 60,
		Devices: []di.Source{{ID: "rebind-dev", Name: "移动盘", Root: dirA, Writable: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	s.Cat = cat
	if err := cat.Find("rebind-dev").Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	// A real admin session proof makes DeliverySession succeed.
	_, token, err := s.Store.Login(adminUser.Name, "demo-long-admin")
	if err != nil {
		t.Fatal(err)
	}
	p := principal{owner: accountOwner(adminUser.ID), allowed: func() bool { return true }, canCopy: func() bool { return true },
		grant: di.DeliveryGrant{Owner: accountOwner(adminUser.ID), Proof: identity.DeliveryProof("", token)}}
	res := s.places(context.Background(), p, libraryRequest{Op: "inbox", Device: "rebind-dev", Path: "inbox", Enabled: boolPtr(true)})
	if res.Status != 200 {
		t.Fatalf("set inbox failed: %+v", res)
	}
	// Tamper with stored binding to simulate a root/share-layout change under same path.
	refs, err := s.Store.Places(p.owner, "inbox")
	if err != nil || len(refs) != 1 {
		t.Fatal("expected saved inbox", refs, err)
	}
	// Changing the binding string simulates a different root/share binding;
	// the stored old binding no longer matches current catalog binding.
	// (Direct DB rewrite via SavePlace with an old binding to verify cleanup.)
	if err := s.Store.SavePlace(p.owner, "inbox", "rebind-dev", "inbox", "old-root-binding"); err != nil {
		t.Fatal(err)
	}
	out := s.places(context.Background(), p, libraryRequest{Op: "places"})
	var rep placesReply
	if out.Status != 200 || json.Unmarshal(out.Data, &rep) != nil {
		t.Fatalf("places failed: %+v", out)
	}
	if len(rep.Inboxes) != 0 {
		t.Fatal("rebound inbox still shown")
	}
	if stored, _ := s.Store.Places(p.owner, "inbox"); len(stored) != 0 {
		t.Fatal("rebound inbox not pruned from DB")
	}
}

func boolPtr(b bool) *bool { return &b }

func TestPlacesGlobalInboxSharedAcrossIdentities(t *testing.T) {
	hubAddr := placeTempEnv(t)
	s := &Server{}
	base := t.TempDir()
	st, err := openTestStore(t, filepath.Join(base, "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	s.Store = st
	adminUser, err := st.Create("管理员甲", "admin-a-pass-123", true)
	if err != nil {
		t.Fatal(err)
	}
	_, adminToken, err := st.Login("管理员甲", "admin-a-pass-123")
	if err != nil {
		t.Fatal(err)
	}
	cfgFile := filepath.Join(base, "devices.json")
	if err := os.WriteFile(cfgFile, []byte(`{"Cache":`+quoteJSON(filepath.Join(base, "cache"))+`,"IntervalSeconds":60}`), 0600); err != nil {
		t.Fatal(err)
	}
	cat, err := di.Load(cfgFile)
	if err != nil {
		t.Fatal(err)
	}
	s.Cat = cat

	// Paired desktop B hosts an inbox folder on its share.
	volDir := filepath.Join(base, "desktop-b")
	if err := os.MkdirAll(filepath.Join(volDir, "收件"), 0700); err != nil {
		t.Fatal(err)
	}
	code, agentID, err := cat.Invite("桌面乙", hubAddr)
	if err != nil {
		t.Fatal(err)
	}
	link := &di.Link{Writable: true}
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() {
		done <- link.ServeVolumes(ctx, code, []di.Volume{{Label: "乙共享", Path: volDir, Write: true}}, nil, func(di.Link) error { return nil }, func() { ready <- struct{}{} })
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
	})
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("agent exited: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("agent did not connect")
	}
	waitUntil(t, 5*time.Second, func() bool {
		d := cat.Find(agentID)
		return d != nil && d.Info().Online
	})
	if err := cat.SetExplorer(agentID, true); err != nil {
		t.Fatal(err)
	}
	if err := cat.SetTransfer(agentID, true); err != nil {
		t.Fatal(err)
	}
	peerDesktop := di.LibraryPeer{ID: agentID, Allowed: func() bool { return true }, CanCopy: func() bool { return true }}

	// 1. Desktop itself configures its own inbox; admin sees the exact same inbox.
	rawDesk, _ := json.Marshal(map[string]any{"op": "inbox", "device": agentID, "path": "乙共享/收件", "enabled": true})
	resDesk := s.pairedLibrary(context.Background(), peerDesktop, "", rawDesk)
	if resDesk.Status != 200 {
		t.Fatalf("desktop set own inbox failed: %+v", resDesk)
	}
	pAdmin := principal{owner: accountOwner(adminUser.ID), allowed: func() bool { return true }, canCopy: func() bool { return true },
		grant: di.DeliveryGrant{Owner: accountOwner(adminUser.ID), Proof: identity.DeliveryProof("", adminToken)}}
	resAdmin := s.places(context.Background(), pAdmin, libraryRequest{Op: "places"})
	var adminRep, deskRep placesReply
	if resAdmin.Status != 200 {
		t.Fatalf("admin places failed: %+v", resAdmin)
	}
	_ = json.Unmarshal(resAdmin.Data, &adminRep)
	_ = json.Unmarshal(resDesk.Data, &deskRep)
	if len(adminRep.Inboxes) != 1 || len(deskRep.Inboxes) != 1 || adminRep.Inboxes[0].Path != "乙共享/收件" || adminRep.Inboxes[0].Device != agentID ||
		deskRep.Inboxes[0].Device != adminRep.Inboxes[0].Device || deskRep.Inboxes[0].Path != adminRep.Inboxes[0].Path {
		t.Fatalf("admin and desktop do not see same global inbox: admin=%+v desk=%+v", adminRep.Inboxes, deskRep.Inboxes)
	}

	// 2. Another admin account re-sets the same device's inbox -> still only one global inbox for device, visible to desktop.
	_, admin2Token, err := st.Login("管理员甲", "admin-a-pass-123")
	_ = admin2Token
	admin2User, err := st.Create("管理员丙", "admin-c-pass-123", true)
	if err != nil {
		t.Fatal(err)
	}
	_, admin2Token, err = st.Login("管理员丙", "admin-c-pass-123")
	if err != nil {
		t.Fatal(err)
	}
	pAdmin2 := principal{owner: accountOwner(admin2User.ID), allowed: func() bool { return true }, canCopy: func() bool { return true },
		grant: di.DeliveryGrant{Owner: accountOwner(admin2User.ID), Proof: identity.DeliveryProof("", admin2Token)}}
	if err := os.Mkdir(filepath.Join(volDir, "乙收件2"), 0700); err != nil {
		t.Fatal(err)
	}
	resRe := s.places(context.Background(), pAdmin2, libraryRequest{Op: "inbox", Device: agentID, Path: "乙共享/乙收件2", Enabled: boolPtr(true)})
	if resRe.Status != 200 {
		t.Fatalf("admin2 re-setting inbox failed: %+v", resRe)
	}
	_ = json.Unmarshal(resRe.Data, &deskRep)
	if len(deskRep.Inboxes) != 1 || deskRep.Inboxes[0].Path != "乙共享/乙收件2" {
		t.Fatalf("admin re-setting device inbox did not replace global inbox: %+v", deskRep.Inboxes)
	}
	resD := s.pairedLibrary(context.Background(), peerDesktop, "", json.RawMessage(`{"op":"places"}`))
	_ = json.Unmarshal(resD.Data, &deskRep)
	if len(deskRep.Inboxes) != 1 || deskRep.Inboxes[0].Path != "乙共享/乙收件2" {
		t.Fatalf("desktop did not see admin's global inbox for its device: %+v", deskRep.Inboxes)
	}

	// 3. Pin stays isolated by owner even though inbox is global.
	s.places(context.Background(), pAdmin2, libraryRequest{Op: "pin", Device: agentID, Path: "乙共享", Enabled: boolPtr(true)})
	s.places(context.Background(), pAdmin, libraryRequest{Op: "places"})
	pinsA, _ := s.Store.Places(pAdmin.owner, "pin")
	pinsC, _ := s.Store.Places(pAdmin2.owner, "pin")
	if len(pinsA) != 0 || len(pinsC) != 1 {
		t.Fatalf("pins leaked across owners: A=%v C=%v", pinsA, pinsC)
	}

	// 4. Non-writable interception: an online inbox whose backing directory is
	// removed/replaced by a regular file is no longer a valid writable target
	// and must be dropped from online reads without affecting offline devices.
	resD2 := s.places(context.Background(), pAdmin, libraryRequest{Op: "inbox", Device: agentID, Path: "乙共享/收件", Enabled: boolPtr(true)})
	if resD2.Status != 200 {
		t.Fatalf("re-set inbox failed: %+v", resD2)
	}
	// Replace the folder on disk with a regular file and refresh the parent index.
	if err := os.RemoveAll(filepath.Join(volDir, "收件")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(volDir, "收件"), []byte("not-a-dir"), 0600); err != nil {
		t.Fatal(err)
	}
	// Trigger live folder listing so snapshot reflects replacement, then check places.
	cat.Find(agentID).Browse(context.Background(), "乙共享", "")
	resNotDir := s.places(context.Background(), pAdmin, libraryRequest{Op: "places"})
	_ = json.Unmarshal(resNotDir.Data, &adminRep)
	if len(adminRep.Inboxes) != 0 {
		t.Fatalf("online inbox pointing to non-directory still shown: %+v", adminRep.Inboxes)
	}

	// Trash cleanup removes global inbox for all identities.
	s.places(context.Background(), pAdmin, libraryRequest{Op: "pin", Device: agentID, Path: "乙共享", Enabled: boolPtr(true)})
	if err := s.Store.RelocateLocations(agentID, "乙共享", "", ""); err != nil {
		t.Fatal(err)
	}
	resAdminAfterTrash := s.places(context.Background(), pAdmin, libraryRequest{Op: "places"})
	_ = json.Unmarshal(resAdminAfterTrash.Data, &adminRep)
	if len(adminRep.Inboxes) != 0 {
		t.Fatalf("global inbox not cleaned after trash: %+v", adminRep.Inboxes)
	}
}

func quoteJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func openTestStore(t *testing.T, path string) (*identity.Store, error) {
	t.Helper()
	st, err := identity.Open(path)
	if err != nil {
		return nil, err
	}
	t.Cleanup(func() { _ = st.Close() })
	return st, nil
}

func waitUntil(t *testing.T, d time.Duration, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("condition did not become true before timeout")
}
