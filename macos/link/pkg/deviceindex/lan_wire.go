// Copyright (c) 2026 IsletDrive contributors. MIT.
// Shared LAN protocol. Only a pinned center can send a file plan. A data
// connection accepts a one-use opaque capability and a stream of bytes.
// Paths, size limits and access rights never come from the connecting peer.
package deviceindex

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"math/big"
	"net"
	"strconv"
	"strings"
	"time"
)

const (
	lanControlProtocol = "folio-local-control/1"
	lanDataProtocol    = "folio-local-data/1"
	lanService         = "parcel.folio.invalid"
	lanFrameLimit      = 4 << 20
	lanChunk           = 768 << 10
	lanMaxFile         = 64 << 30
)

var errLAN = errors.New("局域网连接不可用")

type lanFile struct {
	Rel  string `json:",omitempty"`
	Size int64
}
type lanOffer struct {
	ID, Secret  string
	Addresses   []string
	Certificate []byte
	Size        int64
}
type lanCommand struct {
	Op, ID string
	Path   string    `json:",omitempty"`
	Files  []lanFile `json:",omitempty"`
	Offer  *lanOffer `json:",omitempty"`
}
type lanResult struct {
	ID       string
	OK       bool
	Progress int64     `json:",omitempty"`
	Offer    *lanOffer `json:",omitempty"`
	Sum      string    `json:",omitempty"`
	Hashes   []string  `json:",omitempty"`
}

type lanNetwork struct {
	addr net.IP
	net  *net.IPNet
}

// Resolve addresses only when a user initiates a transfer. No discovery
// broadcasts, DNS, external connectivity tests or listening on wildcard IPs.
var lanNetworks = func() []lanNetwork {
	var networks []lanNetwork
	interfaces, _ := net.Interfaces()
	for _, iface := range interfaces {
		if iface.Flags&(net.FlagUp|net.FlagBroadcast) != net.FlagUp|net.FlagBroadcast ||
			iface.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 {
			continue
		}
		name := strings.ToLower(iface.Name)
		if strings.HasPrefix(name, "docker") || strings.HasPrefix(name, "veth") || strings.HasPrefix(name, "utun") || strings.HasPrefix(name, "tailscale") {
			continue
		}
		addresses, _ := iface.Addrs()
		for _, address := range addresses {
			a, ok := address.(*net.IPNet)
			if !ok {
				continue
			}
			ip := a.IP.To4()
			ones, _ := a.Mask.Size()
			if ones < 8 || ip == nil || !ip.IsPrivate() {
				continue
			}
			networks = append(networks, lanNetwork{ip, a})
			if len(networks) >= 6 {
				return networks
			}
		}
	}
	return networks
}

// Check the peer address itself as well as the interface. A wide subnet on
// a private address may span public addresses. When accepting a connection
// only allow the subnet for the specific listener to which it was sent.
func lanLocal(nets []lanNetwork, ip, bound net.IP) net.IP {
	ip = ip.To4()
	if ip == nil || (!ip.IsPrivate() && !ip.IsLoopback()) {
		return nil
	}
	var best net.IP
	prefix := -1
	for _, n := range nets {
		if bound != nil && !n.addr.Equal(bound) || !n.net.Contains(ip) || n.addr.IsLoopback() != ip.IsLoopback() {
			continue
		}
		ones, bits := n.net.Mask.Size()
		if bits != 32 || ones <= prefix {
			continue
		}
		if ones < 31 {
			hostMask := ^binary.BigEndian.Uint32(n.net.Mask)
			host := binary.BigEndian.Uint32(ip) & hostMask
			if host == 0 || host == hostMask {
				continue
			}
		}
		best, prefix = n.addr, ones
	}
	return best
}

func lanCertificate() (tls.Certificate, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	t := x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{lanService}, NotBefore: now.Add(-24 * time.Hour), NotAfter: now.Add(24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, &t, &t, pub, priv)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}, err
}
func lanHex(s string, n int) bool {
	if len(s) != n {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

type lanStream struct {
	conn          net.Conn
	total, offset int64
	hash          hash.Hash
}

func lanConnect(ctx context.Context, o *lanOffer) (*lanStream, error) {
	if o == nil || !lanHex(o.Secret, 64) || !lanHex(o.ID, 32) || len(o.Addresses) > 6 || o.Size <= 0 || o.Size > lanMaxFile {
		return nil, errLAN
	}
	cert, err := x509.ParseCertificate(o.Certificate)
	if err != nil {
		return nil, errLAN
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	cfg := &tls.Config{RootCAs: pool, ServerName: lanService, MinVersion: tls.VersionTLS13, NextProtos: []string{lanDataProtocol}}
	nets := lanNetworks()
	for _, addr := range o.Addresses {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			continue
		}
		p, _ := strconv.Atoi(port)
		ip := net.ParseIP(host)
		local := lanLocal(nets, ip, nil)
		if p < 1024 || p > 65535 || local == nil {
			continue
		}
		attempt, cancel := context.WithTimeout(ctx, 950*time.Millisecond)
		dialer := tls.Dialer{NetDialer: &net.Dialer{LocalAddr: &net.TCPAddr{IP: local}}, Config: cfg}
		conn, err := dialer.DialContext(attempt, "tcp4", (&net.TCPAddr{IP: ip, Port: p}).String())
		cancel()
		if err != nil {
			continue
		}
		state := conn.(*tls.Conn).ConnectionState()
		if state.NegotiatedProtocol != lanDataProtocol || len(state.PeerCertificates) == 0 || !cert.Equal(state.PeerCertificates[0]) {
			conn.Close()
			continue
		}
		conn.SetDeadline(time.Now().Add(3 * time.Second))
		var ack string
		if sendFrame(conn, o.Secret) != nil || readFrame(conn, &ack) != nil || ack != o.ID {
			conn.Close()
			continue
		}
		return &lanStream{conn: conn, total: o.Size, hash: sha256.New()}, nil
	}
	return nil, errLAN
}
func (w *lanStream) chunk(body []byte) (string, error) {
	if len(body) == 0 || len(body) > lanChunk || w.offset+int64(len(body)) > w.total {
		return "", errLAN
	}
	w.conn.SetDeadline(time.Now().Add(9 * time.Second))
	if err := binary.Write(w.conn, binary.BigEndian, uint32(len(body))); err != nil {
		return "", err
	}
	n, err := w.conn.Write(body)
	if err != nil || n != len(body) {
		return "", errLAN
	}
	sum := sha256.Sum256(body)
	var ack [32]byte
	if _, err = io.ReadFull(w.conn, ack[:]); err != nil || ack != sum {
		return "", errLAN
	}
	w.hash.Write(body)
	w.offset += int64(len(body))
	return hex.EncodeToString(sum[:]), nil
}
func (w *lanStream) sum() string { return hex.EncodeToString(w.hash.Sum(nil)) }
