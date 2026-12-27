package main

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	di "isletdrive.local/core/pkg/deviceindex"
)

const nodeSessionCookie = "islet_node_sid"

func authFailure(w http.ResponseWriter, status int, code, reason string) {
	webResult(w, status, map[string]string{"code": code, "error": reason})
}

func setNodeCookie(w http.ResponseWriter, r *http.Request, session string) {
	c := &http.Cookie{Name: nodeSessionCookie, Value: session, Path: "/api/", HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: r.TLS != nil}
	if session == "" {
		c.MaxAge = -1
		c.Expires = time.Unix(1, 0)
	}
	http.SetCookie(w, c)
}

func validSession(value string) bool {
	if len(value) != 43 {
		return false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(value)
	return err == nil && len(decoded) == 32
}

// The transport guard is checked first, including on login/logout. A valid
// device or loopback credential alone must never reveal the node inventory.
// True means an authenticated request for the shared directory API only.
func (c *nodeConsole) authorizeAccount(w http.ResponseWriter, r *http.Request) bool {
	request := di.NodeAccountRequest{Action: "session"}
	if cookie, err := r.Cookie(nodeSessionCookie); err == nil && validSession(cookie.Value) {
		request.Session = cookie.Value
	}
	switch r.URL.Path {
	case "/api/login":
		var fields struct {
			Name     string `json:"name"`
			Password string `json:"password"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
		dec.DisallowUnknownFields()
		if dec.Decode(&fields) != nil || dec.Decode(new(any)) != io.EOF || strings.TrimSpace(fields.Name) == "" || fields.Password == "" || len(fields.Name) > 256 || len(fields.Password) > 4096 {
			authFailure(w, 400, "invalid", "请输入有效的用户名和密码。")
			return false
		}
		request = di.NodeAccountRequest{Action: "login", Name: strings.TrimSpace(fields.Name), Password: fields.Password}
	case "/api/logout":
		setNodeCookie(w, r, "")
		if request.Session == "" {
			webResult(w, 200, map[string]bool{"ok": true})
			return false
		}
		request.Action = "logout"
	default:
		if request.Session == "" {
			authFailure(w, 401, "login", "请使用中心管理员账号登录。")
			return false
		}
	}
	var res di.NodeAccountResult
	if c.account != nil {
		var err error
		res, err = c.account(r.Context(), request)
		if err != nil {
			res = di.NodeAccountResult{}
		}
	}
	switch res.Status {
	case http.StatusOK:
		if request.Action == "logout" {
			webResult(w, 200, map[string]bool{"ok": true})
			return false
		}
		if res.Name != "" {
			if request.Action == "login" {
				if !validSession(res.Session) {
					break
				}
				setNodeCookie(w, r, res.Session)
			}
			if r.URL.Path == "/api/shares" {
				return true
			}
			webResult(w, 200, map[string]any{"name": res.Name, "admin": true})
			return false
		}
	case http.StatusUnauthorized:
		reason := "登录已失效，请重新登录。"
		if request.Action == "login" {
			reason = "用户名、密码或管理员权限不正确。"
		}
		authFailure(w, 401, "login", reason)
		return false
	case http.StatusTooManyRequests:
		w.Header().Set("Retry-After", "60")
		authFailure(w, 429, "rate", "登录尝试过于频繁，请稍后再试。")
		return false
	}
	authFailure(w, 503, "unavailable", "暂时无法向中心验证账号，请稍后重试。")
	return false
}
