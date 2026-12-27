package deviceindex

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A local direct upload's only copy after handoff is the hidden destination
// stage. Simulate a center restart once the original sender has disconnected.
func TestLANSealedHandoffSurvivesRestart(t *testing.T) {
	lanLoopback(t)
	base := loadTestBaseDir(t)
	c := loadTestStartHub(t, base)
	b, dst, _ := pairedLAN(t, c, base, "inbox")
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	open := func() *CopyQueue {
		q := NewCopyQueue(c)
		t.Cleanup(q.Close)
		must(t, q.EnableDeliveries(func(string, string, string) bool { return true }))
		return q
	}
	q := open()
	body := bytes.Repeat([]byte("payload"), 1024)
	ids := map[string]string{}
	stages := map[string]string{}
	for _, name := range []string{"ok", "changed", "existing", "canceled", "expired"} {
		req := DeliveryRequest{Nonce: key(), To: b.ID, Files: []DeliveryFile{{Path: name, Size: int64(len(body))}}}
		r, e := q.StartDelivery(testGrant, req)
		must(t, e)
		offer, e := q.DirectOffer(ctx, testGrant, r.ID)
		must(t, e)
		o := offer.(*lanOffer)
		w, e := lanConnect(ctx, o)
		must(t, e)
		_, e = w.chunk(body)
		must(t, e)
		q.setTestHook(func(event, dev, p string, _ int64) error {
			if event == "before-publish" && p == name {
				return q.Control(testGrant.Owner, r.ID, "pause")
			}
			return nil
		})
		_, e = q.DirectSeal(ctx, testGrant, r.ID, o.ID, w.sum())
		w.conn.Close()
		must(t, e)
		waitDelivery(t, q, r.ID, "paused")
		q.mu.Lock()
		stage := q.tasks[r.ID].stage
		q.mu.Unlock()
		ids[name] = r.ID
		stages[name] = filepath.Join(dst, stage, "payload")
	}
	// Simulate a journal whose lifetime elapsed while the center was down.
	q.mu.Lock()
	expired := q.out.parcels[ids["expired"]].rec
	expired.Expires = time.Now().Add(-time.Hour)
	err := q.out.disk.save(expired)
	q.mu.Unlock()
	must(t, err)
	q.Close()
	for name, stage := range stages {
		raw, e := os.ReadFile(stage)
		must(t, e)
		if !bytes.Equal(raw, body) {
			t.Fatalf("%s incomplete after shutdown", name)
		}
	}
	must(t, os.WriteFile(stages["changed"], bytes.Repeat([]byte{42}, len(body)), 0600))
	must(t, os.WriteFile(filepath.Join(dst, "existing"), []byte("original"), 0600))
	q = open()
	if e := q.Control(testGrant.Owner, ids["expired"], "resume"); e == nil {
		t.Fatal("expired delivery resumed")
	}
	delete(ids, "expired")
	for name, id := range ids {
		state := waitDelivery(t, q, id, "paused")
		if state.Route != "lan" || state.Bytes != int64(len(body)) {
			t.Fatalf("lost route %v", state)
		}
		if name == "canceled" {
			must(t, q.Control(testGrant.Owner, id, "cancel"))
			waitDelivery(t, q, id, "canceled")
			continue
		}
		must(t, q.Control(testGrant.Owner, id, "resume"))
		if name == "ok" {
			waitDelivery(t, q, id, "done")
		} else {
			waitDelivery(t, q, id, "failed")
			if q.Control(testGrant.Owner, id, "retry") == nil {
				t.Fatal("retried direct upload without source")
			}
		}
	}
	for name, want := range map[string][]byte{"ok": body, "existing": []byte("original")} {
		raw, e := os.ReadFile(filepath.Join(dst, name))
		must(t, e)
		if !bytes.Equal(raw, want) {
			t.Fatalf("unexpected content for %s", name)
		}
	}
	for _, name := range []string{"canceled", "changed", "expired"} {
		if _, e := os.Stat(filepath.Join(dst, name)); !os.IsNotExist(e) {
			t.Fatalf("%s published unexpectedly", name)
		}
	}
	loadWait(t, "all private stages removed", 5*time.Second, func() bool {
		names, _ := filepath.Glob(filepath.Join(dst, ".cloudreve-part-*"))
		return len(names) == 0
	})
}
