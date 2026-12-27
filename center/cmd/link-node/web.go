package main

import (
	"context"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	di "isletdrive.local/core/pkg/deviceindex"
)

//go:embed web/*
var consoleBundle embed.FS

type webPolicy interface {
	status() nodeStatus
	apply(nodeChange) (nodeStatus, error)
}

type nodeConsole struct {
	ctl      webPolicy
	host     string
	verify   func(*http.Request) bool
	localKey bool
	account  func(context.Context, di.NodeAccountRequest) (di.NodeAccountResult, error)
	library  func(context.Context, string, json.RawMessage) (di.LibraryReply, error)
}

// Authorization is based on the actual peer of the socket. No proxy headers,
// cookies from the center or pairing credentials are trusted by this service.
func newConsole(ctl webPolicy) (*nodeConsole, error) {
	addr := os.Getenv("ISLET_NODE_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:15214"
	}
	ap, err := netip.ParseAddrPort(addr)
	if err != nil || !ap.Addr().Is4() || ap.Port() == 0 || ap.String() != addr {
		return nil, di.ErrPath
	}
	c := &nodeConsole{host: addr, ctl: ctl}
	if ap.Addr().IsLoopback() {
		file := os.Getenv("ISLET_NODE_KEY_FILE")
		if file == "" && os.Getenv("CREDENTIALS_DIRECTORY") != "" {
			file = filepath.Join(os.Getenv("CREDENTIALS_DIRECTORY"), "console-key")
		}
		info, e := os.Lstat(file)
		if !filepath.IsAbs(file) || e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 66 {
			return nil, di.ErrDenied
		}
		data, e := os.ReadFile(file)
		if e != nil {
			return nil, e
		}
		key := strings.TrimSpace(string(data))
		if _, e = hex.DecodeString(key); e != nil || len(key) != 64 {
			return nil, di.ErrDenied
		}
		c.localKey = true
		c.verify = func(r *http.Request) bool {
			remote, err := netip.ParseAddrPort(r.RemoteAddr)
			return err == nil && remote.Addr().IsLoopback() &&
				subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+key)) == 1
		}
		return c, nil
	}
	shared := netip.MustParsePrefix("100.64.0.0/10")
	user, err := strconv.ParseUint(os.Getenv("ISLET_NODE_OWNER"), 10, 64)
	if !shared.Contains(ap.Addr()) || err != nil || user == 0 {
		return nil, di.ErrDenied
	}
	client := &http.Client{
		Timeout:       2 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/tailscale/tailscaled.sock")
		}, IdleConnTimeout: 30 * time.Second, MaxConnsPerHost: 8, MaxResponseHeaderBytes: 16 << 10},
	}
	stable := os.Getenv("ISLET_NODE_ADMIN_DEVICE")
	c.verify = func(r *http.Request) bool { return webPeer(r, client, user, stable) }
	return c, nil
}

func webPeer(r *http.Request, client *http.Client, owner uint64, stable string) bool {
	addr, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || !netip.MustParsePrefix("100.64.0.0/10").Contains(addr.Addr()) || owner == 0 {
		return false
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet,
		"http://local-tailscaled.sock/localapi/v0/whois?addr="+url.QueryEscape(addr.String()), nil)
	if err != nil {
		return false
	}
	req.Header.Set("Sec-Tailscale", "localapi")
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return false
	}
	var response struct {
		UserProfile struct{ ID uint64 }
		Node        struct {
			User      uint64
			StableID  string
			Tags      []string
			Expired   bool
			Addresses []netip.Prefix
		}
	}
	if json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&response) != nil {
		return false
	}
	n := response.Node
	if n.Expired || n.User != owner || response.UserProfile.ID != owner || len(n.Tags) > 0 || n.StableID == "" || stable != "" && stable != n.StableID {
		return false
	}
	for _, ip := range n.Addresses {
		if ip.Bits() == 32 && ip.Addr() == addr.Addr() {
			return true
		}
	}
	return false
}
func consoleStatus(s nodeStatus) any {
	name, _ := os.Hostname()
	return struct {
		nodeStatus
		Name string `json:"name"`
	}{s, name}
}

func webResult(w http.ResponseWriter, code int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(data)
}
func webFailure(w http.ResponseWriter, code int, msg string) {
	webResult(w, code, map[string]string{"error": msg})
}

func (c *nodeConsole) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	path := r.URL.Path
	site, origin := r.Header.Get("Sec-Fetch-Site"), r.Header.Get("Origin")
	if r.Host != c.host || r.URL.RawQuery != "" || (site != "" && site != "same-origin" && site != "none" && path != "/") ||
		(origin != "" && origin != "http://"+c.host) {
		webFailure(w, 403, "请直接访问本机的管理地址。")
		return
	}
	if path != "/api/library" && path != "/api/shares" && path != "/api/login" && path != "/api/logout" && path != "/api/session" {
		if r.Method != http.MethodGet {
			h.Set("Allow", "GET")
			webFailure(w, 405, "请求方式不支持。")
			return
		}
		mimeType := map[string]string{"/": "text/html; charset=utf-8",
			"/mark.svg":        "image/svg+xml",
			"/send-journal.js": "text/javascript; charset=utf-8",
			"/quick.js":        "text/javascript; charset=utf-8",
			"/quick.css":       "text/css; charset=utf-8",
			"/alerts.js":       "text/javascript; charset=utf-8",
			"/clipboard.js":    "text/javascript; charset=utf-8",
			"/clipboard.css":   "text/css; charset=utf-8",
			"/send-places.js":  "text/javascript; charset=utf-8",
			"/delivery.js":     "text/javascript; charset=utf-8", "/sender.js": "text/javascript; charset=utf-8",
			"/send.css": "text/css; charset=utf-8", "/send.js": "text/javascript; charset=utf-8",
			"/library.css": "text/css; charset=utf-8", "/library.js": "text/javascript; charset=utf-8",
			"/browser-downloads.js": "text/javascript; charset=utf-8", "/node-library.js": "text/javascript; charset=utf-8",
			"/stylekit.css": "text/css; charset=utf-8", "/node.css": "text/css; charset=utf-8",
			"/stylekit.js": "text/javascript; charset=utf-8", "/node.js": "text/javascript; charset=utf-8"}[path]
		if path == "/" {
			path = "/index.html"
		}
		if mimeType != "" {
			if data, e := consoleBundle.ReadFile("web" + path); e == nil {
				h.Set("Content-Type", mimeType)
				_, _ = w.Write(data)
				return
			}
		}
		webFailure(w, 404, "页面不存在。")
		return
	}
	allowed := "GET, POST"
	methodOK := r.Method == http.MethodGet || r.Method == http.MethodPost
	switch path {
	case "/api/session":
		allowed, methodOK = "GET", r.Method == http.MethodGet
	case "/api/login", "/api/logout", "/api/library":
		allowed, methodOK = "POST", r.Method == http.MethodPost
	}
	if !methodOK {
		h.Set("Allow", allowed)
		webFailure(w, 405, "请求方式不支持。")
		return
	}
	if r.Header.Get("X-Islet-Node") != "1" || r.Method == http.MethodPost && origin != "http://"+c.host {
		webFailure(w, 403, "请求来源不符，请重新打开本机管理页。")
		return
	}
	if !c.verify(r) {
		if c.localKey {
			authFailure(w, 401, "key", "请输入本机管理密钥。")
		} else {
			authFailure(w, 403, "device", "请使用管理员的 Tailscale 设备访问。")
		}
		return
	}
	if r.Method == http.MethodPost {
		kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || kind != "application/json" {
			webFailure(w, 415, "请提交 JSON 格式的数据。")
			return
		}
	}
	// A library call is checked against this device's center session in
	// the same round-trip as the requested operation, including each chunk.
	if path == "/api/library" {
		c.serveLibrary(w, r)
		return
	}
	if !c.authorizeAccount(w, r) {
		return
	}
	if r.Method == http.MethodGet {
		webResult(w, 200, consoleStatus(c.ctl.status()))
		return
	}
	var change nodeChange
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&change) != nil || dec.Decode(new(any)) != io.EOF || change.Revision == "" || len(change.Roots) > 144 {
		webFailure(w, 400, "配置格式不正确。")
		return
	}
	status, err := c.ctl.apply(change)
	switch {
	case err == nil:
		webResult(w, 200, consoleStatus(status))
	case errors.Is(err, di.ErrChanged):
		webFailure(w, 409, "配置已变化，请重新读取后再修改。")
	case errors.Is(err, di.ErrBusy):
		webFailure(w, 409, "存储服务忙，请稍后重试。")
	case errors.Is(err, di.ErrDenied):
		webFailure(w, 403, "读写未确认或目录不可写。")
	case errors.Is(err, di.ErrPath):
		webFailure(w, 400, "目录已变化或权限无效，请重新读取。")
	default:
		webFailure(w, 500, "本机未能保存配置，请检查服务状态。")
	}
}

func startNodeWeb(ctx context.Context, ctl *nodeController, link di.Link) (func(), error) {
	c, err := newConsole(ctl)
	if err != nil {
		return nil, err
	}
	c.account = link.NodeAccount
	c.library = link.Library
	listener, err := net.Listen("tcp4", c.host)
	if err != nil {
		return nil, err
	}
	s := &http.Server{Handler: c, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 9 * time.Second,
		WriteTimeout: 25 * time.Second, IdleTimeout: 35 * time.Second, MaxHeaderBytes: 16 << 10,
		BaseContext: func(net.Listener) context.Context { return ctx }}
	go func() { _ = s.Serve(listener) }()
	stop := func() { _ = s.Close() }
	cancel := context.AfterFunc(ctx, stop)
	return func() { cancel(); stop() }, nil
}
