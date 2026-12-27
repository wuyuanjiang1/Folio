package httpui

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"

	"isletdrive.local/core/internal/identity"
	"isletdrive.local/core/pkg/deviceindex"
)

//go:embed web/*
var serverWebAssets embed.FS

const serverCSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

type Server struct {
	Store       *identity.Store
	Cat         *deviceindex.Catalog
	clips       clipBoard
	initLibrary sync.Once
	copies      *deviceindex.CopyQueue
}

type serverUserKey struct{}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	if s.Cat != nil && s.Store != nil {
		s.initLibrary.Do(func() {
			s.copies = deviceindex.NewCopyQueue(s.Cat)
			s.Cat.SetLibraryHandler(s.pairedLibrary)
			s.Cat.SetNodeAccounts(s.nodeAccount)
			if err := s.copies.EnableDeliveries(s.Store.DeliverySession); err != nil {
				log.Print("Folio: ", err)
			}
		})
	}

	s.accountRoutes(mux)
	s.fileRoutes(mux)
	s.deviceRoutes(mux)
	s.libraryRoutes(mux)

	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			fail(w, http.StatusMethodNotAllowed, "请求方法不允许")
			return
		}
		ok(w, struct {
			Name    string `json:"name"`
			Ready   bool   `json:"ready"`
			Version string `json:"version"`
		}{Name: "Folio", Ready: true, Version: "1.5.0"})
	})

	apiNotFound := func(w http.ResponseWriter, r *http.Request) {
		fail(w, http.StatusNotFound, "接口不存在")
	}
	mux.HandleFunc("/api", apiNotFound)
	mux.HandleFunc("/api/", apiNotFound)

	webRoot, err := fs.Sub(serverWebAssets, "web")
	if err != nil {
		webRoot = nil
	}

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			fail(w, http.StatusMethodNotAllowed, "请求方法不允许")
			return
		}
		if r.URL.Path == "/session" || r.URL.Path == "/admin/home" {
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		if r.URL.Path == "/device-files" || r.URL.Path == "/device-files/" {
			serverServeWebFile(w, webRoot, "index.html")
			return
		}
		if r.URL.Path == "/" {
			serverServeWebFile(w, webRoot, "index.html")
			return
		}
		name := strings.TrimPrefix(r.URL.Path, "/")
		if strings.Contains(name, "/") || !serverWebNameAllowed(name) {
			fail(w, http.StatusNotFound, "页面不存在")
			return
		}
		serverServeWebFile(w, webRoot, name)
	})

	return serverGuard(mux)
}

// Close releases background copies before shutting down the account store.
func (s *Server) Close() {
	if s.copies != nil {
		s.copies.Close()
		s.Cat.SetLibraryHandler(nil)
		s.Cat.SetNodeAccounts(nil)
	}
}

func serverServeWebFile(w http.ResponseWriter, root fs.FS, name string) {
	if root == nil {
		fail(w, http.StatusInternalServerError, "页面资源不可用")
		return
	}
	data, err := fs.ReadFile(root, name)
	if err != nil {
		fail(w, http.StatusNotFound, "页面不存在")
		return
	}

	var contentType string
	switch {
	case name == "index.html":
		contentType = "text/html; charset=utf-8"
	case name == "mark.svg":
		contentType = "image/svg+xml"
	case strings.HasSuffix(name, ".js"):
		contentType = "text/javascript; charset=utf-8"
	case strings.HasSuffix(name, ".css"):
		contentType = "text/css; charset=utf-8"
	default:
		fail(w, http.StatusNotFound, "页面不存在")
		return
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func serverWebNameAllowed(name string) bool {
	if name == "" || strings.ContainsAny(name, "/\\\x00") || !fs.ValidPath(name) {
		return false
	}
	if name == "mark.svg" {
		return true
	}
	return strings.HasSuffix(name, ".js") || strings.HasSuffix(name, ".css")
}

func serverGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", serverCSP)
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cache-Control", "no-store")

		if serverCrossSite(r) {
			fail(w, http.StatusForbidden, "禁止跨站请求")
			return
		}
		if r.Method != http.MethodGet && !serverHasWriteHeader(r.Header) {
			fail(w, http.StatusForbidden, "请求校验失败")
			return
		}

		next.ServeHTTP(w, r)
	})
}

func serverHasWriteHeader(h http.Header) bool {
	values := h.Values("X-Islet")
	return len(values) == 1 && values[0] == "1"
}

func serverCrossSite(r *http.Request) bool {
	for _, raw := range r.Header.Values("Sec-Fetch-Site") {
		for _, part := range strings.Split(raw, ",") {
			if strings.EqualFold(strings.TrimSpace(part), "cross-site") {
				return true
			}
		}
	}

	origins := r.Header.Values("Origin")
	if len(origins) == 0 {
		return false
	}
	if len(origins) != 1 {
		return true
	}
	return !serverSameOrigin(origins[0], r.Host, r.TLS != nil)
}

func serverSameOrigin(origin, host string, secure bool) bool {
	u, err := url.Parse(origin)
	if err != nil || host == "" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return false
	}
	if u.Path != "" && u.Path != "/" {
		return false
	}

	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http":
		if secure || os.Getenv("ISLET_SECURE_COOKIE") == "1" {
			return false
		}
	case "https":
		if !secure && os.Getenv("ISLET_SECURE_COOKIE") != "1" {
			return false
		}
	default:
		return false
	}

	return serverSameHost(u.Host, host, scheme)
}

func serverSameHost(originHost, requestHost, scheme string) bool {
	oh := serverNormalizeHost(originHost, scheme)
	rh := serverNormalizeHost(requestHost, scheme)
	return oh != "" && rh != "" && strings.EqualFold(oh, rh)
}

func serverNormalizeHost(host, scheme string) string {
	host = strings.ToLower(host)
	if scheme == "http" {
		return strings.TrimSuffix(host, ":80")
	}
	if scheme == "https" {
		return strings.TrimSuffix(host, ":443")
	}
	return host
}

func ok(w http.ResponseWriter, v any) {
	body, err := json.Marshal(struct {
		Data any `json:"data"`
	}{Data: v})
	if err != nil {
		fail(w, http.StatusInternalServerError, "服务器内部错误")
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func fail(w http.ResponseWriter, status int, msg string) {
	body, err := json.Marshal(struct {
		Error string `json:"error"`
	}{Error: msg})
	if err != nil {
		body = []byte(`{"error":"请求失败"}`)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func decode(w http.ResponseWriter, r *http.Request, dst any, limit int64) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.EqualFold(mediaType, "application/json") {
		fail(w, http.StatusUnsupportedMediaType, "仅支持 JSON 请求")
		return false
	}

	if limit < 0 {
		limit = 0
	}
	if r.Body == nil {
		fail(w, http.StatusBadRequest, "请求格式不正确")
		return false
	}
	if r.ContentLength >= 0 && r.ContentLength > limit {
		fail(w, http.StatusRequestEntityTooLarge, "请求内容过大")
		return false
	}

	body := http.MaxBytesReader(w, r.Body, limit)
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()

	if err := dec.Decode(dst); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			fail(w, http.StatusRequestEntityTooLarge, "请求内容过大")
		} else {
			fail(w, http.StatusBadRequest, "请求格式不正确")
		}
		return false
	}

	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			fail(w, http.StatusRequestEntityTooLarge, "请求内容过大")
		} else {
			fail(w, http.StatusBadRequest, "请求格式不正确")
		}
		return false
	}
	return true
}

func (s *Server) signed(fn http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token := sessionToken(r)
		if token == "" {
			fail(w, http.StatusUnauthorized, "请先登录")
			return
		}
		if s == nil || s.Store == nil {
			fail(w, http.StatusInternalServerError, "服务暂时不可用")
			return
		}
		user, err := s.Store.Resolve(token)
		if err != nil || user.Disabled {
			fail(w, http.StatusUnauthorized, "登录已失效")
			return
		}
		ctx := context.WithValue(r.Context(), serverUserKey{}, user)
		fn(w, r.WithContext(ctx))
	}
}

func (s *Server) admin(fn http.HandlerFunc) http.HandlerFunc {
	return s.signed(func(w http.ResponseWriter, r *http.Request) {
		if !current(r).Admin {
			fail(w, http.StatusForbidden, "需要管理员权限")
			return
		}
		fn(w, r)
	})
}

func current(r *http.Request) identity.User {
	if r == nil {
		return identity.User{}
	}
	user, _ := r.Context().Value(serverUserKey{}).(identity.User)
	return user
}

func sessionToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	cookie, err := r.Cookie("islet_sid")
	if err != nil || cookie == nil {
		return ""
	}
	return cookie.Value
}
