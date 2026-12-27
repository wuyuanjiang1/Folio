package deviceindex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

// Use the real pin, ALPN and hub listener while a storage session stays open.
func TestLibraryPairedPeer(t *testing.T) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	c, _, other := writablePair(t)
	dir := t.TempDir()
	must(t, c.initHub(dir))
	must(t, c.hub.listen())
	defer c.hub.listener.Close()
	code, id, err := c.Invite("测试桌面", c.hub.listener.Addr().String())
	must(t, err)
	calls := make(chan LibraryPeer, 8)
	c.SetLibraryHandler(func(ctx context.Context, p LibraryPeer, session string, body json.RawMessage) LibraryReply {
		if p.Node || !p.Allowed() || session != "" || p.ID != id || !bytes.Contains(body, []byte("search")) {
			return LibraryReply{Status: 403}
		}
		calls <- p
		return LibraryReply{Status: 200, Data: json.RawMessage(`{"total":1}`)}
	})
	defer c.SetLibraryHandler(nil)
	folder := t.TempDir()
	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready := make(chan Link, 1)
	done := make(chan error, 1)
	go func() {
		l := Link{Writable: true}
		done <- l.ServeVolumes(parent, code, []Volume{{Label: "D", Path: folder}}, nil, func(link Link) error { ready <- link; return nil }, func() {})
	}()
	var client Link
	select {
	case client = <-ready:
	case err := <-done:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("pairing timed out")
	}
	waitLink(t, func() bool { return c.Find(id).Info().Online })
	raw := json.RawMessage(`{"op":"search"}`)
	assertDenied := func(l Link) {
		t.Helper()
		if _, err := l.Library(parent, "", raw); !errors.Is(err, ErrDenied) {
			t.Fatal("ungranted access", err)
		}
	}
	assertDenied(client)
	if c.SetTransfer(id, true) == nil || c.SetTransfer(other.ID, true) == nil {
		t.Fatal("copy without explorer")
	}
	must(t, c.SetExplorer(id, true))
	invalid := client
	invalid.Secret = strings.Repeat("0", 64)
	assertDenied(invalid)
	invalid = client
	invalid.Writable = false
	assertDenied(invalid)
	if _, err := client.Library(parent, strings.Repeat("a", 43), raw); !errors.Is(err, ErrDenied) {
		t.Fatal("unexpected node access", err)
	}
	call := func() LibraryPeer {
		t.Helper()
		b, err := client.DesktopLibrary(string(raw))
		must(t, err)
		if string(b) != `{"total":1}` {
			t.Fatal(string(b))
		}
		select {
		case p := <-calls:
			return p
		case <-time.After(3 * time.Second):
			t.Fatal("handler not called")
		}
		return LibraryPeer{}
	}
	readOnly := call()
	if !readOnly.Allowed() || readOnly.CanCopy() {
		t.Fatal("copy implicitly granted")
	}
	must(t, c.SetTransfer(id, true))
	allowed := call()
	if !allowed.CanCopy() {
		t.Fatal("copy denied")
	}
	reload := Hub{dir: dir}
	reload.loadExplorer()
	if !reload.explorer[id] || !reload.explorer[copyGrant(id)] {
		t.Fatal("copy grant was not saved")
	}
	must(t, c.SetTransfer(id, false))
	must(t, c.SetTransfer(id, true))
	if allowed.CanCopy() || allowed.Allowed() {
		t.Fatal("stale task regained access")
	}
	live := call()
	must(t, c.SetExplorer(id, false))
	assertDenied(client)
	must(t, c.SetExplorer(id, true))
	if live.Allowed() || call().CanCopy() || c.DeviceInfo(c.Find(id)).Transfer {
		t.Fatal("stale copy permission")
	}
	must(t, c.SetTransfer(id, true))
	atDetach := call()
	c.SetLibraryHandler(nil)
	if atDetach.CanCopy() || atDetach.Allowed() {
		t.Fatal("detached handler kept its grant")
	}
	c.SetLibraryHandler(func(context.Context, LibraryPeer, string, json.RawMessage) LibraryReply {
		return LibraryReply{Status: 403}
	})
	if atDetach.CanCopy() || atDetach.Allowed() {
		t.Fatal("reattach revived a stale grant")
	}
	if !c.Find(id).Info().Online {
		t.Fatal("library handshake displaced storage")
	}
}

func TestLibraryFrames(t *testing.T) {
	var b bytes.Buffer
	if err := writeLibraryFrame(&b, strings.Repeat("a", 128), 64); !errors.Is(err, ErrPath) || b.Len() != 0 {
		t.Fatal(err)
	}
	for _, raw := range [][]byte{{0, 0, 0, 0}, {255, 255, 255, 255}, {0, 0, 0, 4, 'x'}} {
		if readLibraryFrame(bytes.NewReader(raw), new(string), libraryResponseLimit) == nil {
			t.Fatal("invalid frame accepted")
		}
	}
}
