package main

import (
	"encoding/json"
	"io"
	di "isletdrive.local/core/pkg/deviceindex"
	"net/http"
)

func (c *nodeConsole) serveLibrary(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie(nodeSessionCookie)
	if err != nil || !validSession(cookie.Value) {
		authFailure(w, 401, "login", "请登录后访问设备文件。")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, di.LibraryRequestLimit))
	if err != nil || !json.Valid(body) {
		webFailure(w, 400, "请求格式不正确。")
		return
	}
	if c.library == nil {
		authFailure(w, 503, "unavailable", "暂时无法连接中心。")
		return
	}
	result, err := c.library(r.Context(), cookie.Value, body)
	if err != nil {
		authFailure(w, 503, "unavailable", "中心暂时不可用，请检查连接后重试。")
		return
	}
	switch {
	case result.Status == http.StatusUnauthorized:
		setNodeCookie(w, r, "")
		authFailure(w, 401, "login", "登录已失效，请重新登录。")
	case result.Status == 200 && len(result.Data) != 0:
		webResult(w, 200, struct {
			Data json.RawMessage `json:"data"`
		}{result.Data})
	case result.Status >= 400 && result.Status <= 599 && result.Error != "":
		webFailure(w, result.Status, result.Error)
	default:
		webFailure(w, 502, "中心未能完成请求。")
	}
}
