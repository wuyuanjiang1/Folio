package httpui

import (
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	"isletdrive.local/core/internal/identity"
)

const (
	accountSessionCookie         = "islet_sid"
	accountBodyLimit       int64 = 64 << 10
	accountLoginWindow           = time.Minute
	accountLoginLimit            = 5
	accountLoginMaxActive        = 8
	accountLoginMaxRecords       = 4096
	accountLoginSweepEvery       = accountLoginWindow / 2
)

type accountLoginPayload struct {
	Name     string `json:"name"`
	Password string `json:"password"`
}

type accountPasswordPayload struct {
	OldPassword string `json:"oldPassword"`
	NewPassword string `json:"newPassword"`
}

type accountCreateUserPayload struct {
	Name     string `json:"name"`
	Password string `json:"password"`
	Admin    bool   `json:"admin"`
}

type accountUserStatePayload struct {
	ID       int64 `json:"id"`
	Disabled *bool `json:"disabled"`
}

func (s *Server) accountRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/session", s.signed(s.accountSession))
	m.HandleFunc("POST /api/login", s.accountLogin)
	m.HandleFunc("POST /api/logout", s.signed(s.accountLogout))
	m.HandleFunc("POST /api/password", s.signed(s.accountPassword))
	m.HandleFunc("GET /api/users", s.admin(s.accountUsers))
	m.HandleFunc("POST /api/users", s.admin(s.accountCreateUser))
	m.HandleFunc("POST /api/users/state", s.admin(s.accountUserState))
}

type accountUserView struct {
	identity.User
	LocalStorage bool `json:"localStorage"`
	LinkLocal    bool `json:"linkLocal"`
}

func accountUserViewOf(u identity.User) accountUserView {
	linkLocal := false
	if host, _, err := net.SplitHostPort(os.Getenv("CR_LINK_LISTEN")); err == nil {
		ip := net.ParseIP(host)
		linkLocal = host == "localhost" || (ip != nil && ip.IsLoopback())
	}
	return accountUserView{
		User:         u,
		LocalStorage: u.Admin && os.Getenv("CR_LOCAL_SOCKET") != "",
		LinkLocal:    u.Admin && linkLocal,
	}
}

func (s *Server) accountSession(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if u.ID == 0 {
		fail(w, http.StatusUnauthorized, "未登录")
		return
	}
	ok(w, accountUserViewOf(u))
}

func (s *Server) accountLogin(w http.ResponseWriter, r *http.Request) {
	finish, status, msg := accountLoginGuardFor(s).enter(accountClientIP(r))
	if finish == nil {
		fail(w, status, msg)
		return
	}

	finished := false
	defer func() {
		if !finished {
			finish(false)
		}
	}()

	var in accountLoginPayload
	if !decode(w, r, &in, accountBodyLimit) {
		return
	}

	u, token, err := s.Store.Login(in.Name, in.Password)
	if err != nil {
		finished = true
		finish(true)
		fail(w, http.StatusUnauthorized, "用户名或密码错误")
		return
	}

	finished = true
	finish(false)
	accountSetSessionCookie(w, r, token)
	ok(w, accountUserViewOf(u))
}

func (s *Server) accountLogout(w http.ResponseWriter, r *http.Request) {
	token := sessionToken(r)
	var err error
	if token != "" {
		err = s.Store.Logout(token)
	}
	accountClearSessionCookie(w, r)
	if err != nil {
		fail(w, http.StatusInternalServerError, "退出登录失败，请重试")
		return
	}
	if s.copies != nil {
		s.copies.RevokeInvalid(accountOwner(current(r).ID))
	}
	ok(w, nil)
}

func (s *Server) accountPassword(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if u.ID == 0 {
		fail(w, http.StatusUnauthorized, "未登录")
		return
	}

	var in accountPasswordPayload
	if !decode(w, r, &in, accountBodyLimit) {
		return
	}

	if err := s.Store.ChangePassword(u.ID, in.OldPassword, in.NewPassword); err != nil {
		fail(w, http.StatusBadRequest, "无法修改密码，请检查原密码和新密码")
		return
	}

	if token := sessionToken(r); token != "" {
		_ = s.Store.Logout(token)
	}
	if s.copies != nil {
		s.copies.RevokeInvalid(accountOwner(u.ID))
	}
	accountClearSessionCookie(w, r)
	ok(w, nil)
}

func (s *Server) accountUsers(w http.ResponseWriter, r *http.Request) {
	users, err := s.Store.List()
	if err != nil {
		fail(w, http.StatusInternalServerError, "读取用户列表失败")
		return
	}
	if users == nil {
		users = []identity.User{}
	}
	ok(w, users)
}

func (s *Server) accountCreateUser(w http.ResponseWriter, r *http.Request) {
	var in accountCreateUserPayload
	if !decode(w, r, &in, accountBodyLimit) {
		return
	}

	u, err := s.Store.Create(in.Name, in.Password, in.Admin)
	if err != nil {
		fail(w, http.StatusBadRequest, "无法创建用户，请检查用户名和密码")
		return
	}
	ok(w, u)
}

func (s *Server) accountUserState(w http.ResponseWriter, r *http.Request) {
	u := current(r)
	if u.ID == 0 {
		fail(w, http.StatusUnauthorized, "未登录")
		return
	}

	var in accountUserStatePayload
	if !decode(w, r, &in, accountBodyLimit) {
		return
	}
	if in.ID <= 0 || in.Disabled == nil {
		fail(w, http.StatusBadRequest, "无效的用户")
		return
	}

	if err := s.Store.Disable(u.ID, in.ID, *in.Disabled); err != nil {
		fail(w, http.StatusBadRequest, "无法更新用户状态")
		return
	}
	if *in.Disabled && s.copies != nil {
		s.copies.RevokeInvalid(accountOwner(in.ID))
	}
	ok(w, nil)
}

func accountSetSessionCookie(w http.ResponseWriter, r *http.Request, token string) {
	http.SetCookie(w, &http.Cookie{
		Name:     accountSessionCookie,
		Value:    token,
		Path:     "/",
		MaxAge:   int(identity.Lifetime / time.Second),
		HttpOnly: true,
		Secure:   accountCookieSecure(r),
		SameSite: http.SameSiteStrictMode,
	})
}

func accountClearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     accountSessionCookie,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		Expires:  time.Unix(1, 0).UTC(),
		HttpOnly: true,
		Secure:   accountCookieSecure(r),
		SameSite: http.SameSiteStrictMode,
	})
}

func accountCookieSecure(r *http.Request) bool {
	return r.TLS != nil || os.Getenv("ISLET_SECURE_COOKIE") == "1"
}

func accountClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

var accountLoginGuards sync.Map

func accountLoginGuardFor(s *Server) *accountLoginGuard {
	if v, ok := accountLoginGuards.Load(s); ok {
		return v.(*accountLoginGuard)
	}
	g := newAccountLoginGuard()
	v, _ := accountLoginGuards.LoadOrStore(s, g)
	return v.(*accountLoginGuard)
}

func newAccountLoginGuard() *accountLoginGuard {
	return &accountLoginGuard{
		window:      accountLoginWindow,
		limit:       accountLoginLimit,
		maxInflight: accountLoginMaxActive,
		maxRecords:  accountLoginMaxRecords,
		records:     make(map[string]*accountLoginRecord),
		lastSweep:   time.Now(),
	}
}

type accountLoginGuard struct {
	mu          sync.Mutex
	window      time.Duration
	limit       int
	maxInflight int
	maxRecords  int
	inflight    int
	records     map[string]*accountLoginRecord
	lastSweep   time.Time
}

type accountLoginRecord struct {
	failures []time.Time
	pending  int
	seen     time.Time
}

func (g *accountLoginGuard) enter(ip string) (func(bool), int, string) {
	now := time.Now()
	g.mu.Lock()
	defer g.mu.Unlock()

	if now.Sub(g.lastSweep) >= accountLoginSweepEvery || len(g.records) >= g.maxRecords {
		g.sweepLocked(now)
		g.lastSweep = now
	}

	cutoff := now.Add(-g.window)
	rec := g.records[ip]
	if rec != nil {
		g.pruneLocked(rec, cutoff)
		if rec.pending == 0 && len(rec.failures) == 0 {
			delete(g.records, ip)
			rec = nil
		}
	}

	used := 0
	if rec != nil {
		used = len(rec.failures) + rec.pending
	}
	if used >= g.limit {
		return nil, http.StatusTooManyRequests, "登录尝试过于频繁，请稍后再试"
	}
	if g.inflight >= g.maxInflight {
		return nil, http.StatusTooManyRequests, "登录请求过多，请稍后再试"
	}

	if rec == nil {
		if len(g.records) >= g.maxRecords {
			g.evictLocked()
		}
		if len(g.records) >= g.maxRecords {
			return nil, http.StatusTooManyRequests, "登录请求过多，请稍后再试"
		}
		rec = &accountLoginRecord{}
		g.records[ip] = rec
	}

	rec.pending++
	rec.seen = now
	g.inflight++
	return func(failed bool) {
		g.finish(ip, failed)
	}, 0, ""
}

func (g *accountLoginGuard) finish(ip string, failed bool) {
	now := time.Now()
	g.mu.Lock()
	defer g.mu.Unlock()

	if g.inflight > 0 {
		g.inflight--
	}
	rec := g.records[ip]
	if rec == nil {
		return
	}
	if rec.pending > 0 {
		rec.pending--
	}
	rec.seen = now
	g.pruneLocked(rec, now.Add(-g.window))

	if failed {
		if len(rec.failures) >= g.limit {
			copy(rec.failures, rec.failures[1:])
			rec.failures = rec.failures[:len(rec.failures)-1]
		}
		rec.failures = append(rec.failures, now)
	}

	if rec.pending == 0 && len(rec.failures) == 0 {
		delete(g.records, ip)
	}
}

func (g *accountLoginGuard) pruneLocked(rec *accountLoginRecord, cutoff time.Time) {
	n := 0
	for n < len(rec.failures) && !rec.failures[n].After(cutoff) {
		n++
	}
	if n == 0 {
		return
	}
	copy(rec.failures, rec.failures[n:])
	rec.failures = rec.failures[:len(rec.failures)-n]
}

func (g *accountLoginGuard) sweepLocked(now time.Time) {
	cutoff := now.Add(-g.window)
	for ip, rec := range g.records {
		g.pruneLocked(rec, cutoff)
		if rec.pending == 0 && len(rec.failures) == 0 {
			delete(g.records, ip)
		}
	}
}

func (g *accountLoginGuard) evictLocked() {
	var oldestIP string
	var oldest time.Time
	found := false
	for ip, rec := range g.records {
		if rec.pending > 0 {
			continue
		}
		if !found || rec.seen.Before(oldest) {
			found = true
			oldestIP = ip
			oldest = rec.seen
		}
	}
	if found {
		delete(g.records, oldestIP)
	}
}
