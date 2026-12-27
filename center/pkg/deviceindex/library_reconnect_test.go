package deviceindex

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Real loopback Link with no access outside the test roots. On a reconnect
// with unchanged grants the center can answer from disk, even if the user
// has not yet reopened the folder. Equal display names are not a grant.
func TestIdleReconnectRetainsOnlyVerifiedShares(t *testing.T) {
	base := loadTestBaseDir(t)
	c := loadTestStartHub(t, base)
	invite, id, err := c.Invite("inbox", c.hub.listener.Addr().String())
	must(t, err)
	a, b := filepath.Join(base, "first"), filepath.Join(base, "second")
	for _, root := range []string{a, b} {
		must(t, os.MkdirAll(filepath.Join(root, "nested"), 0700))
	}
	must(t, os.WriteFile(filepath.Join(a, "nested", "cached.txt"), []byte("keep"), 0600))
	must(t, os.WriteFile(filepath.Join(b, "nested", "new.txt"), []byte("new"), 0600))
	l := Link{Writable: true}
	attach := func(root string) func() {
		t.Helper()
		ctx, cancel := context.WithCancel(context.Background())
		code := invite
		invite = ""
		done := make(chan error, 1)
		go func() {
			done <- l.ServeVolumes(ctx, code, []Volume{{Label: "same", Path: root, Identity: "vol", Write: true}}, nil, func(Link) error { return nil }, func() {})
		}()
		loadWait(t, "connect", 5*time.Second, func() bool { d := c.Find(id); return d != nil && d.Info().Online })
		return func() {
			cancel()
			select {
			case <-done:
			case <-time.After(4 * time.Second):
				t.Fatal("disconnect timed out")
			}
			loadWait(t, "disconnect", 4*time.Second, func() bool { return !c.Find(id).Info().Online })
		}
	}
	stop := attach(a)
	d := c.Find(id)
	d.Browse(context.Background(), "same", "")
	d.Browse(context.Background(), "same/nested", "")
	original := d.indexView()
	if original.scope.Binding == "" {
		t.Fatal("missing share binding")
	}
	stored, err := os.Stat(d.remoteCacheFile())
	must(t, err)
	stop()
	must(t, os.WriteFile(filepath.Join(a, "nested", "external.txt"), []byte("new"), 0600))
	stop = attach(a)
	if d.indexView().snap != original.snap {
		t.Fatal("reconnect replaced a verified index")
	}
	if _, ok := c.IndexEntry(id, "same/nested/cached.txt"); !ok {
		t.Fatal("lost previous snapshot")
	}
	if _, ok := c.IndexEntry(id, "same/nested/external.txt"); ok {
		t.Fatal("unexpected rescan on reconnect")
	}
	d.Browse(context.Background(), "same/nested", "external")
	if _, ok := c.IndexEntry(id, "same/nested/external.txt"); ok {
		t.Fatal("search walked a folder")
	}
	// The synthetic root is unchanged, even though nested gained a file.
	d.Browse(context.Background(), "", "")
	current, err := os.Stat(d.remoteCacheFile())
	must(t, err)
	if !os.SameFile(stored, current) {
		t.Fatal("unchanged listing rewrote encrypted cache")
	}
	d.Browse(context.Background(), "same/nested", "")
	if _, ok := c.IndexEntry(id, "same/nested/external.txt"); !ok {
		t.Fatal("did not refresh on browse")
	}
	fresh := newRemote(d.remote.spec)
	fresh.owner = c
	loadDeviceSnapshot(fresh, "")
	if _, count := fresh.List("same/nested", "external.txt", 0, 60); count != 1 || fresh.Info().Online || fresh.indexView().scope.Binding != original.scope.Binding {
		t.Fatal("browse not persisted across restart")
	}
	stop()
	// The sending computer may have gone away before the receiving volume
	// is replaced. Neither a delivery nor old staging cleanup may touch it.
	q := NewCopyQueue(c)
	defer q.Close()
	must(t, q.EnableDeliveries(func(string, string, string) bool { return true }))
	hit, ok := c.IndexEntry(id, "same/nested")
	if !ok || len(hit.DestinationTag()) != 64 {
		t.Fatal("missing offline destination tag")
	}
	req := DeliveryRequest{Nonce: key(), To: id, Target: "same/nested", DestinationTag: hit.DestinationTag(), Files: []DeliveryFile{{Path: "private.txt", Size: 1}}}
	receipt, err := q.StartDelivery(testGrant, req)
	must(t, err)
	_, err = q.AppendDelivery(testGrant, receipt.ID, 0, []byte{1})
	must(t, err)
	_, err = q.SealDelivery(testGrant, receipt.ID)
	must(t, err)
	waitDelivery(t, q, receipt.ID, "waiting")
	stop = attach(b)
	defer stop()
	if _, ok := c.IndexEntry(id, "same/nested/cached.txt"); ok {
		t.Fatal("stale name exposed under same label")
	}
	if _, ok := c.IndexEntry(id, "same/nested/new.txt"); ok {
		t.Fatal("reconnect walked a new share")
	}
	d.Browse(context.Background(), "same/nested", "")
	if _, ok := c.IndexEntry(id, "same/nested/new.txt"); !ok {
		t.Fatal("changed share did not browse")
	}
	waitDelivery(t, q, receipt.ID, "failed")
	req.Nonce = key()
	if _, err := q.StartDelivery(testGrant, req); err != ErrShareChanged {
		t.Fatalf("offline local task accepted by replacement: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(b, "nested", "private.txt")); !os.IsNotExist(err) {
		t.Fatalf("delivery on a replacement disk: %v", err)
	}
}

func TestIdleLegacyTagCannotProveScope(t *testing.T) {
	if (scopePolicy{}).reusable(scopePolicy{}) {
		t.Fatal("empty scope tags matched")
	}
	l := Link{Secret: key() + key(), Writable: true}
	roots := []Volume{{Label: "same", Path: "directory", Identity: "mounted-1", Write: true}}
	binding := l.indexScope(roots, nil)
	if binding == "" || binding == l.indexScope(roots, []string{"private"}) {
		t.Fatal("missing exclusions in share identity")
	}
	roots[0].Identity = "mounted-2"
	if binding == l.indexScope(roots, nil) {
		t.Fatal("same path on another disk reused old metadata")
	}
}
