package deviceindex

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"github.com/pkg/sftp"
	"io"
	"log"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type invite struct {
	id, name string
	until    time.Time
}
type Hub struct {
	mu                 sync.Mutex
	dir                string
	box                cipher.AEAD
	cert               tls.Certificate
	items              map[string]*Device
	invites            map[string]invite
	listener           net.Listener
	catalog            *Catalog
	explorer           map[string]bool
	sessions           map[net.Conn]string
	nodeAccounts       NodeAccountHandler
	libraryHandler     LibraryHandler
	libraryRevokeHooks map[uint64]func(string)
	libraryRevokeSeq   uint64
	libraryEpoch       map[string]uint64
	libraryPeers       map[net.Conn]string
}

func (c *Catalog) All() []*Device {
	if c.hub == nil {
		return c.Devices
	}
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	ds := make([]*Device, 0, len(h.items))
	for _, d := range h.items {
		ds = append(ds, d)
	}
	sort.Slice(ds, func(i, j int) bool { return ds[i].ID < ds[j].ID })
	return append(append([]*Device{}, c.Devices...), ds...)
}
func newRemote(s Spec) *Device {
	writable := s.Writable
	if s.Kind == "agent" && s.Plan != nil {
		for _, v := range s.Plan.Selected {
			writable = writable || v.Writable
		}
	}
	return &Device{Source: Source{ID: s.ID, Name: s.Name, Writable: writable}, remote: &remote{spec: s}, data: &snapshot{}}
}
func atomicWrite(file string, data []byte) error {
	f, e := os.CreateTemp(filepath.Dir(file), ".link-*")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(data)
	if e == nil {
		e = f.Sync()
	}
	ce := f.Close()
	if e != nil {
		return e
	}
	if ce != nil {
		return ce
	}
	return os.Rename(f.Name(), file)
}
func (c *Catalog) initHub(dir string) error {
	dir, e := filepath.Abs(dir)
	if e != nil {
		return e
	}
	for _, d := range c.Devices {
		if inside(d.Root, dir) {
			return ErrPath
		}
	}
	h := &Hub{dir: dir, items: map[string]*Device{}, invites: map[string]invite{}}
	keyfile := filepath.Join(dir, ".link.key")
	file := filepath.Join(dir, ".link.enc")
	data, e := os.ReadFile(file)
	if e != nil && !os.IsNotExist(e) {
		return e
	}
	secret, err := os.ReadFile(keyfile)
	if os.IsNotExist(err) && os.IsNotExist(e) {
		secret = make([]byte, 64)
		rand.Read(secret)
		f, err := os.OpenFile(keyfile, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		_, err = f.Write(secret)
		ce := f.Close()
		if err != nil {
			return err
		}
		if ce != nil {
			return ce
		}
	}
	if len(secret) != 64 {
		return errors.New("missing or invalid .link.key")
	}
	block, err := aes.NewCipher(secret[:32])
	if err != nil {
		return err
	}
	h.box, err = cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return err
	}
	signer := ed25519.NewKeyFromSeed(secret[32:])
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC), NotAfter: time.Date(2055, 1, 1, 0, 0, 0, 0, time.UTC), DNSNames: []string{"cloudreve-link.local"}, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, signer.Public(), signer)
	if err != nil {
		return err
	}
	h.cert = tls.Certificate{Certificate: [][]byte{der}, PrivateKey: signer}
	h.catalog = c
	h.loadExplorer()
	c.hub = h
	if os.IsNotExist(e) {
		return nil
	}
	plain, err := h.box.Open(nil, nil, data, nil)
	if err != nil {
		return err
	}
	var specs []Spec
	if err = json.Unmarshal(plain, &specs); err != nil {
		return err
	}
	agents := false
	for _, s := range specs {
		if c.Find(s.ID) != nil {
			return ErrExists
		}
		d := newRemote(s)
		d.owner = c
		loadDeviceSnapshot(d, "")
		h.items[s.ID] = d
		if s.Kind == "agent" {
			agents = true
		}
	}
	for _, d := range h.items {
		if d.remote.spec.Kind == "sftp" || d.remote.spec.Kind == "local" {
			go c.refreshRemote(d)
		}
	}
	if agents {
		if err = h.listen(); err != nil {
			log.Printf("Folio link unavailable: %v", err)
		}
	}
	return nil
}
func (h *Hub) save() error {
	var specs []Spec
	for _, d := range h.items {
		specs = append(specs, d.remote.spec)
	}
	b, e := json.Marshal(specs)
	if e != nil {
		return e
	}
	return atomicWrite(filepath.Join(h.dir, ".link.enc"), h.box.Seal(nil, nil, b, nil))
}
func (c *Catalog) RemoveRemote(id string) error {
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	d, ok := h.items[id]
	if !ok {
		return ErrPath
	}
	if !d.writer.TryLock() {
		return ErrBusy
	}
	defer d.writer.Unlock()
	delete(h.items, id)
	if e := h.save(); e != nil {
		h.items[id] = d
		return e
	}
	d.remote.mu.Lock()
	defer d.remote.mu.Unlock()
	d.remote.revoked = true
	h.removedFromExplorer(id)
	if err := d.resetIndex(true, scopePolicy{}); err != nil {
		log.Printf("[library] %s: failed to remove old cache: %v", d.ID, err)
	}
	if cl := d.remote.agent; cl != nil {
		cl.Close()
	}
	return nil
}
func (c *Catalog) SaveSFTP(s Spec) (string, error) {
	s.Plan = nil
	if e := s.Test(); e != nil {
		return "", e
	}
	s.ID = "sftp-" + key()
	d := newRemote(s)
	h := c.hub
	d.owner = c
	h.mu.Lock()
	defer h.mu.Unlock()
	h.items[s.ID] = d
	if e := h.save(); e != nil {
		delete(h.items, s.ID)
		return "", e
	}
	go c.refreshRemote(d)
	return s.ID, nil
}
func endpoint() string {
	addr := os.Getenv("CR_LINK_LISTEN")
	if addr == "" {
		addr = ":15213"
	}
	return addr
}
func (c *Catalog) Endpoint() string {
	host, port, _ := net.SplitHostPort(endpoint())
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
		addrs, _ := net.InterfaceAddrs()
		for _, a := range addrs {
			if ip, _, _ := net.ParseCIDR(a.String()); ip.To4() != nil && ip.IsPrivate() {
				host = ip.String()
				break
			}
		}
	}
	return net.JoinHostPort(host, port)
}
func digest(b []byte) string {
	h := sha256.Sum256(b)
	return base64.RawURLEncoding.EncodeToString(h[:])
}
func (c *Catalog) Invite(name, address string) (string, string, error) {
	host, port, e := net.SplitHostPort(address)
	p, err := strconv.Atoi(port)
	if e != nil || err != nil || p < 1 || p > 65535 || host == "" || strings.ContainsAny(address, "| \r\n/") {
		return "", "", ErrPath
	}
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	if e = h.listen(); e != nil {
		return "", "", e
	}
	for k, v := range h.invites {
		if time.Now().After(v.until) || v.name == name {
			delete(h.invites, k)
		}
	}
	if len(h.invites) >= 64 {
		return "", "", ErrBusy
	}
	token := key()
	id := "link-" + key()
	h.invites[token] = invite{id, name, time.Now().Add(10 * time.Minute)}
	return address + "|" + digest(h.cert.Certificate[0]) + "|" + token, id, nil
}
func (h *Hub) listen() error {
	if h.listener != nil {
		return nil
	}
	ln, err := tls.Listen("tcp", endpoint(), &tls.Config{Certificates: []tls.Certificate{h.cert}, MinVersion: tls.VersionTLS13, NextProtos: []string{explorerProtocol, diskProtocol, nodeAccountProtocol, libraryProtocol, nodeLibraryProtocol, lanControlProtocol}})
	if err != nil {
		return err
	}
	h.listener = ln
	go func() {
		slots := make(chan struct{}, 64)
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			select {
			case slots <- struct{}{}:
				go func() { defer func() { <-slots }(); h.accept(conn) }()
			default:
				conn.Close()
			}
		}
	}()
	return nil
}

type hello struct {
	LAN               string `json:",omitempty"`
	ID, Secret, Token string
	IndexScope        string `json:",omitempty"`
	Writable          bool
}

func sendFrame(w io.Writer, v any) error {
	return sendLimitedFrame(w, v, 2048)
}
func sendLimitedFrame(w io.Writer, v any, limit uint16) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	if len(b) > int(limit) {
		return ErrPath
	}
	if e = binary.Write(w, binary.BigEndian, uint16(len(b))); e != nil {
		return e
	}
	_, e = w.Write(b)
	return e
}
func readFrame(r io.Reader, v any) error {
	return readLimitedFrame(r, v, 2048)
}
func readLimitedFrame(r io.Reader, v any, limit uint16) error {
	var n uint16
	if e := binary.Read(r, binary.BigEndian, &n); e != nil {
		return e
	}
	if n == 0 || n > limit {
		return ErrPath
	}
	b := make([]byte, n)
	if _, e := io.ReadFull(r, b); e != nil {
		return e
	}
	return json.Unmarshal(b, v)
}
func (h *Hub) authorize(a hello) *Device {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(a.Secret) != 64 {
		return nil
	}
	hash := digest([]byte(a.Secret))
	if a.ID != "" {
		d := h.items[a.ID]
		if d == nil || d.remote.spec.Kind != "agent" || d.remote.spec.Hash != hash || a.Writable != d.remote.spec.Writable {
			return nil
		}
		return d
	}
	inv, ok := h.invites[a.Token]
	if !ok || time.Now().After(inv.until) {
		return nil
	}
	s := Spec{ID: inv.id, Name: inv.name, Kind: "agent", Hash: hash, Writable: a.Writable}
	d := newRemote(s)
	d.owner = h.catalog
	h.items[s.ID] = d
	if h.save() != nil {
		delete(h.items, s.ID)
		return nil
	}
	delete(h.invites, a.Token)
	return d
}
func (h *Hub) accept(conn net.Conn) {
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(15 * time.Second))
	var a hello
	if readFrame(conn, &a) != nil {
		return
	}
	if t, ok := conn.(*tls.Conn); ok {
		switch t.ConnectionState().NegotiatedProtocol {
		case lanControlProtocol:
			h.attachLAN(conn, a)
			return
		case explorerProtocol:
			h.serveExplorer(conn, a)
			return
		case libraryProtocol, nodeLibraryProtocol:
			h.serveLibrary(conn, a, t.ConnectionState().NegotiatedProtocol == nodeLibraryProtocol)
			return
		case nodeAccountProtocol:
			h.serveNodeAccount(conn, a)
			return
		}
	}
	managed := false
	if t, ok := conn.(*tls.Conn); ok {
		managed = t.ConnectionState().NegotiatedProtocol == diskProtocol
	}
	if managed && (a.Token != "" || a.ID == "" || a.Writable) {
		return
	}
	d := h.authorize(a)
	if d == nil || (!managed && d.remote.spec.Plan != nil) {
		sendFrame(conn, "")
		return
	}
	if sendFrame(conn, d.ID) != nil {
		return
	}
	var inventory []ManagedDisk
	if managed {
		var err error
		inventory, err = negotiateDisks(conn, d)
		if err != nil {
			return
		}
	}
	cl, e := sftp.NewClientPipe(conn, conn)
	if e != nil {
		return
	}
	defer cl.Close()
	conn.SetDeadline(time.Time{})
	r := d.remote
	r.mu.Lock()
	if r.revoked {
		r.mu.Unlock()
		return
	}
	old := r.agent
	r.agent = nil
	scope := effectiveScope(inventory, r.spec.Plan)
	if !managed {
		if b, err := base64.RawURLEncoding.DecodeString(a.IndexScope); err == nil && len(b) == sha256.Size {
			scope.Binding = a.IndexScope
		}
	}
	if err := d.resetIndex(false, scope); err != nil {
		r.mu.Unlock()
		if old != nil {
			old.Close()
		}
		log.Printf("[library] %s: unable to expire previous cache: %v", d.ID, err)
		return
	}
	r.agent = cl
	priorLAN := r.changeLAN(a.LAN)
	r.disks = inventory
	d.mu.Lock()
	d.idx.connected = true
	d.mu.Unlock()
	r.mu.Unlock()
	if priorLAN != nil {
		priorLAN.Close()
	}
	if old != nil {
		old.Close()
	}
	defer func() {
		r.mu.Lock()
		if r.agent == cl {
			if prev := r.changeLAN(""); prev != nil {
				defer prev.Close()
			}
			r.agent = nil
			d.markDisconnected()
		}
		r.mu.Unlock()
	}()
	go h.catalog.refreshRemote(d)
	done := make(chan struct{})
	go func() { cl.Wait(); close(done) }()
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			conn.SetDeadline(time.Now().Add(40 * time.Second))
			if _, e := cl.Lstat("/"); e != nil {
				return
			}
			conn.SetDeadline(time.Time{})
		}
	}
}

func (c *Catalog) refreshRemote(d *Device) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	d.connectIndex(ctx)
}
