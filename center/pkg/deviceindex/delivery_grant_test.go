package deviceindex

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Revoke and regrant while the queue is stopped, so the callback alone
// could not prevent replay. Reload both the ACL and the outbox from disk.
func TestDeliveryDesktopGenerationSurvivesRestarts(t *testing.T) {
	for _, browser := range []bool{false, true} {
		name := "copy"
		if browser {
			name = "browse"
		}
		t.Run(name, func(t *testing.T) {
			c, _, dst := queueFixture(t)
			dir := t.TempDir()
			must(t, c.initHub(dir))
			const id = "link-test-agent"
			addAgent := func() { c.hub.items[id] = newRemote(Spec{Kind: "agent", ID: id, Name: "桌面客户端"}) }
			addAgent()
			if _, err := c.DeliveryDeviceGrant(id); !errors.Is(err, ErrDenied) {
				t.Fatal("ungranted")
			}
			must(t, c.SetExplorer(id, true))
			must(t, c.SetTransfer(id, true))
			g, err := c.DeliveryDeviceGrant(id)
			must(t, err)
			setFixtureOnline(t, dst, false)
			q := NewCopyQueue(c)
			must(t, q.EnableDeliveries(nil))
			r, err := q.StartDelivery(g, DeliveryRequest{Nonce: key(), To: dst.ID, Files: []DeliveryFile{{Path: "private.bin", Size: 3}}})
			must(t, err)
			_, err = q.AppendDelivery(g, r.ID, 0, []byte("old"))
			must(t, err)
			_, err = q.SealDelivery(g, r.ID)
			must(t, err)
			must(t, q.Control(g.Owner, r.ID, "pause"))
			q.Close()
			must(t, c.initHub(dir))
			addAgent()
			same, err := c.DeliveryDeviceGrant(id)
			must(t, err)
			if g != same {
				t.Fatal("grant was not durable")
			}
			if browser {
				must(t, c.SetExplorer(id, false))
				must(t, c.SetExplorer(id, true))
			} else {
				must(t, c.SetTransfer(id, false))
			}
			must(t, c.SetTransfer(id, true))
			must(t, c.initHub(dir))
			addAgent()
			now, err := c.DeliveryDeviceGrant(id)
			must(t, err)
			if g == now {
				t.Fatal("old grant revived")
			}
			setFixtureOnline(t, dst, true)
			q = NewCopyQueue(c)
			defer q.Close()
			must(t, q.EnableDeliveries(nil))
			v := findTask(t, q, g.Owner, r.ID)
			if v.State != "canceled" {
				t.Fatal(v)
			}
			if q.Control(now.Owner, r.ID, "resume") == nil {
				t.Fatal("revived old job")
			}
			if _, err = os.Stat(filepath.Join(dst.Root, "private.bin")); !os.IsNotExist(err) {
				t.Fatal("old payload published")
			}
		})
	}
}

func TestDeliveryExpirationRemovesPartialAndPaused(t *testing.T) {
	_, _, dst, open, _ := deliveryFixture(t)
	q := open()
	setFixtureOnline(t, dst, false)
	id := testUpload(t, q, dst, "large", []byte("123"))
	waitDelivery(t, q, id, "waiting")
	must(t, q.Control(testGrant.Owner, id, "pause"))
	next, err := q.StartDelivery(testGrant, DeliveryRequest{Nonce: key(), To: dst.ID, Files: []DeliveryFile{{Path: "empty"}}})
	must(t, err)
	q.mu.Lock()
	for _, p := range q.out.parcels {
		p.rec.Expires = time.Now().Add(-time.Second)
		must(t, q.out.disk.save(p.rec))
	}
	q.mu.Unlock()
	q.Close()
	q = open()
	if len(q.Tasks(testGrant.Owner)) != 0 {
		t.Fatal("expired tasks restored")
	}
	for _, id := range []string{id, next.ID} {
		for _, suffix := range []string{".job", ".bin"} {
			if _, e := os.Stat(filepath.Join(q.out.disk.dir, id+suffix)); !os.IsNotExist(e) {
				t.Fatal("spool retained", suffix)
			}
		}
	}
}

func TestDeliveryNodeGrantRetirement(t *testing.T) {
	c, _, dst := queueFixture(t)
	dir := t.TempDir()
	must(t, c.initHub(dir))
	const node = "managed-test-client"
	c.hub.items[node] = newRemote(Spec{Kind: "agent", ID: node, Name: "Linux"})
	session := DeliveryGrant{Owner: "account/91", Node: node, Proof: "node-session"}
	// Node accounts need a paired node and a real admin login, without
	// requiring any desktop-only browsing grants to be turned on.
	open := func() *CopyQueue {
		q := NewCopyQueue(c)
		must(t, q.EnableDeliveries(func(owner, id, proof string) bool {
			return owner == session.Owner && id == node && proof == session.Proof
		}))
		t.Cleanup(q.Close)
		return q
	}
	q := open()
	before, err := c.DeliveryNodeGrant(session)
	must(t, err)
	setFixtureOnline(t, dst, false)
	r, err := q.StartDelivery(before, DeliveryRequest{To: dst.ID, Nonce: key(), Files: []DeliveryFile{{Path: "node.bin"}}})
	must(t, err)
	_, err = q.SealDelivery(before, r.ID)
	must(t, err)
	must(t, q.Control(before.Owner, r.ID, "pause"))
	must(t, c.SetExplorer(node, false))
	must(t, c.SetExplorer(node, true))
	waitForTask(t, q, before.Owner, r.ID, func(v CopyTask) bool { return v.State == "canceled" }, 5*time.Second)
	next, err := c.DeliveryNodeGrant(session)
	must(t, err)
	if next == before || !q.out.authorized(next) || q.out.authorized(before) {
		t.Fatal("node generation reused or rejected current login")
	}
	q.Close()
	c.hub.mu.Lock()
	c.hub.loadExplorer()
	c.hub.mu.Unlock()
	q = open()
	if q.out.authorized(before) || !q.out.authorized(next) {
		t.Fatal("node fencing not restored")
	}
	if _, err = q.SealDelivery(next, r.ID); !errors.Is(err, ErrDeliveryClosed) {
		t.Fatal("new grant reopened old delivery", err)
	}
}
