package deviceindex

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLANRequiresPrivatePeerOnSameInterface(t *testing.T) {
	makeNet := func(cidr string) lanNetwork {
		ip, network, err := net.ParseCIDR(cidr)
		must(t, err)
		return lanNetwork{ip.To4(), network}
	}
	nets := []lanNetwork{makeNet("172.20.0.6/8"), makeNet("192.168.70.10/24"), makeNet("172.20.0.5/24")}
	for _, tc := range []struct{ ip, bound, want string }{
		{"172.20.0.100", "", "172.20.0.5"},
		{"172.20.0.100", "172.20.0.6", "172.20.0.6"},
		{"172.20.0.100", "192.168.70.10", ""},
		{"172.32.0.100", "", ""},
		{"172.15.0.100", "", ""},
		{"192.168.70.255", "", ""},
		{"192.168.70.0", "", ""},
		{"192.168.71.1", "", ""},
		{"192.168.70.1", "", "192.168.70.10"},
		{"100.64.0.1", "", ""},
		{"127.0.0.1", "", ""},
		{"::1", "", ""},
		{"invalid", "", ""},
	} {
		got := lanLocal(nets, net.ParseIP(tc.ip), net.ParseIP(tc.bound))
		if !got.Equal(net.ParseIP(tc.want)) {
			t.Errorf("peer %q on %q: got %v, want %q", tc.ip, tc.bound, got, tc.want)
		}
	}
}

// Only these isolated tests opt in to loopback. Production never binds a
// wildcard interface and never attempts arbitrary IPs supplied by clients.
func lanLoopback(t *testing.T) {
	t.Helper()
	old := lanNetworks
	lanNetworks = func() []lanNetwork {
		ip, n, _ := net.ParseCIDR("127.0.0.1/32")
		return []lanNetwork{{ip.To4(), n}}
	}
	t.Cleanup(func() { lanNetworks = old })
}
func pairedLAN(t *testing.T, c *Catalog, base, name string) (*Device, string, Link) {
	t.Helper()
	root := filepath.Join(base, name)
	must(t, os.Mkdir(root, 0700))
	must(t, os.MkdirAll(filepath.Join(base, "conf"), 0700))
	code, id, err := c.Invite(name, c.hub.listener.Addr().String())
	must(t, err)
	cfg := filepath.Join(base, "conf", name+".json")
	l := Link{Folder: root, Writable: true}
	done := make(chan error, 1)
	go func() { done <- l.Run(cfg, code, func() {}) }()
	t.Cleanup(func() {
		if c.Find(id) != nil {
			_ = c.RemoveRemote(id)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("agent failed to stop")
		}
	})
	loadWait(t, "LAN ready", 5*time.Second, func() bool {
		select {
		case err := <-done:
			t.Fatalf("agent: %v", err)
		default:
		}
		d := c.Find(id)
		return d != nil && d.Info().Online && d.peer() != nil
	})
	var linked Link
	raw, err := os.ReadFile(cfg)
	must(t, err)
	must(t, json.Unmarshal(raw, &linked))
	return c.Find(id), root, linked
}
func TestLANSharedTransfer(t *testing.T) {
	lanLoopback(t)
	base := loadTestBaseDir(t)
	c := loadTestStartHub(t, base)
	a, src, _ := pairedLAN(t, c, base, "sender")
	b, dst, _ := pairedLAN(t, c, base, "receiver")
	body := bytes.Repeat([]byte("direct-data"), 201013)
	must(t, os.MkdirAll(filepath.Join(src, "docs", "empty"), 0700))
	must(t, os.WriteFile(filepath.Join(src, "docs", "a.txt"), body, 0600))
	must(t, os.WriteFile(filepath.Join(src, "docs", "z"), nil, 0600))
	loadWaitIndexIdle(t, c, a.ID, "a.txt", 1)
	q := NewCopyQueue(c)
	defer q.Close()
	must(t, q.EnableDeliveries(func(string, string, string) bool { return true }))
	r, err := q.StartDelivery(testGrant, DeliveryRequest{Nonce: key(), To: b.ID, Items: []CopyItem{{Device: a.ID, Path: "docs"}}})
	must(t, err)
	v := waitDelivery(t, q, r.ID, "done")
	if v.Route != "lan" {
		t.Fatalf("relayed %v", v)
	}
	read, err := os.ReadFile(filepath.Join(dst, "docs", "a.txt"))
	must(t, err)
	if !bytes.Equal(read, body) {
		t.Fatal("wrong bytes")
	}
	if _, err = os.Stat(filepath.Join(dst, "docs", "empty")); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(dst, "docs", "z")); err != nil {
		t.Fatal(err)
	}
	// No network route: the exact same transfer API still completes normally.
	lanNetworks = func() []lanNetwork { return nil }
	r, err = q.StartDelivery(testGrant, DeliveryRequest{Nonce: key(), To: b.ID, Items: []CopyItem{{Device: a.ID, Path: "docs/a.txt"}}})
	must(t, err)
	v = waitDelivery(t, q, r.ID, "done")
	if v.Route != "relay" {
		t.Fatal(v)
	}
	read, err = os.ReadFile(filepath.Join(dst, "a.txt"))
	must(t, err)
	if !bytes.Equal(read, body) {
		t.Fatal("relay bytes")
	}
}
func TestLANRejectsUnboundStream(t *testing.T) {
	lanLoopback(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	agent := lanAgent{entries: map[string]*lanReceiver{}, open: func(context.Context) (lanStore, error) {
		t.Error("unauthenticated connection opened filesystem")
		return lanStore{}, errLAN
	}}
	for _, bad := range []string{"file", "../.cloudreve-part-" + key(), "a//.cloudreve-part-" + key()} {
		if _, ok := lanPlan(lanCommand{ID: key(), Files: []lanFile{{Size: 1}}, Path: bad}); ok {
			t.Fatal(bad)
		}
	}
	result := agent.arm(ctx, lanCommand{ID: key(), Op: "arm", Path: temp("docs"), Files: []lanFile{{Size: 1}}})
	if !result.OK {
		t.Fatal("listen")
	}
	invalid := *result.Offer
	invalid.Secret = key() + key()
	if _, err := lanConnect(ctx, &invalid); err == nil {
		t.Fatal("accepted untrusted peer")
	}
	fake, err := lanCertificate()
	must(t, err)
	invalid = *result.Offer
	invalid.Certificate = fake.Certificate[0]
	if _, err = lanConnect(ctx, &invalid); err == nil {
		t.Fatal("accepted wrong certificate")
	}
	invalid = *result.Offer
	invalid.Addresses = []string{"127.0.0.2:54321", "example.invalid:43210", "127.0.0.1:80"}
	if _, err = lanConnect(ctx, &invalid); err == nil {
		t.Fatal("accepted nonlocal target")
	}
	cancel()
	agent.wg.Wait()
}

func TestLANControlRetriesTransportFailure(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	defer ln.Close()
	l := Link{Address: ln.Addr().String()}
	// Simulate a transient session loss before the server replies to TLS.
	go func() {
		if c, err := ln.Accept(); err == nil {
			c.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if !l.controlLAN(ctx, "", nil) {
		t.Fatal("transient connection failure disabled LAN until unpair/restart")
	}
	cancel()
	if l.controlLAN(ctx, "", nil) {
		t.Fatal("retry after cancellation")
	}
}

func TestLANControlRetriesTransientAttachFailure(t *testing.T) {
	base := loadTestBaseDir(t)
	c := loadTestStartHub(t, base)
	d, _, l := pairedLAN(t, c, base, "same-session")
	ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	d.remote.mu.Lock()
	tag := d.remote.lanTag
	d.remote.mu.Unlock()
	first := d.peer()
	// A second stream must never displace the authenticated one. From the
	// caller's perspective this is the same EOF as a not-yet-ready agent.
	if !l.controlLAN(ctx, tag, nil) || ctx.Err() != nil || d.peer() != first {
		t.Fatal("unexpected takeover or permanent downgrade on an early attach")
	}
	must(t, first.conn.Close())
	loadWait(t, "replacement auxiliary stream", 6*time.Second, func() bool {
		p := d.peer()
		return p != nil && p != first && d.Info().Online
	})
}
