package identity

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

// Lifetime 是单个会话的固定有效期。
const Lifetime = 24 * time.Hour

// 每个用户最多同时保留的会话数量，超出时淘汰最旧的会话。
const maxSessionsPerUser = 8

// 节点会话上限：同一用户在同一节点最多保留的会话数，以及跨全部节点的会话总数上限。
const (
	maxNodeSessionsPerNode  = 8
	maxNodeSessionsPerUser  = 64
	webSessionHashLen       = 32
	nodeSessionKeyPrefixLen = 1 + 32 // 标记字节 + nodeID 摘要
	nodeSessionHashLen      = nodeSessionKeyPrefixLen + 32
)

// nodeSessionHashTag 用于在 token_hash BLOB 中区分节点会话与普通网页会话。
const nodeSessionHashTag byte = 0x4E

var (
	ErrInvalidCredentials = errors.New("identity: invalid credentials")
	ErrInvalidName        = errors.New("identity: invalid name")
	ErrInvalidPassword    = errors.New("identity: invalid password")
	ErrNameTaken          = errors.New("identity: name already exists")
	ErrInvalidToken       = errors.New("identity: invalid or expired token")
	ErrForbidden          = errors.New("identity: forbidden")
	ErrNotFound           = errors.New("identity: user not found")
	ErrCannotDisableSelf  = errors.New("identity: cannot disable yourself")
)

// User 是对外暴露的账号信息，不包含密码哈希。
type User struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	Admin    bool   `json:"admin"`
	Disabled bool   `json:"disabled"`
}

// Store 封装独立的 SQLite 账号数据库。
type Store struct {
	db *sql.DB
}

// dummyHash 用于在账号不存在时执行一次等价的 bcrypt 校验，避免按耗时枚举用户名。
var dummyHash = func() []byte {
	h, err := bcrypt.GenerateFromPassword([]byte("isletdrive-dummy-password"), bcrypt.DefaultCost)
	if err != nil {
		return nil
	}
	return h
}()

// Open 打开或创建 SQLite 数据库，并初始化账号相关表结构。
func Open(path string) (*Store, error) {
	if path == "" {
		return nil, errors.New("identity: empty database path")
	}

	var dsn string
	switch {
	case path == ":memory:":
		dsn = path
	case strings.HasPrefix(path, "file:"):
		dsn = addPragmas(path)
	default:
		// 提前创建并收紧权限，避免 SQLite 按默认权限创建文件。
		f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
		if err != nil {
			return nil, fmt.Errorf("identity: create database file: %w", err)
		}
		if err := f.Close(); err != nil {
			return nil, fmt.Errorf("identity: close database file: %w", err)
		}
		if err := os.Chmod(path, 0o600); err != nil {
			return nil, fmt.Errorf("identity: secure database file: %w", err)
		}

		abs, err := filepath.Abs(path)
		if err != nil {
			return nil, fmt.Errorf("identity: resolve database path: %w", err)
		}
		dsn = fileDSN(abs)
	}

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("identity: open database: %w", err)
	}

	// 单连接可以保证本进程内的所有操作按顺序执行。
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	db.SetConnMaxIdleTime(0)

	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("identity: connect database: %w", err)
	}

	initStmts := []string{
		`PRAGMA foreign_keys = ON`,
		`PRAGMA busy_timeout = 5000`,
		`CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			name_key TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			admin INTEGER NOT NULL DEFAULT 0 CHECK (admin IN (0, 1)),
			disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
		)`,
		`CREATE TABLE IF NOT EXISTS sessions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			token_hash BLOB NOT NULL UNIQUE,
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`,
		`CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)`,
		librarySchema,
		placeSchema,
	}
	for _, stmt := range initStmts {
		if _, err := db.Exec(stmt); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("identity: initialize database: %w", err)
		}
	}

	return &Store{db: db}, nil
}

// Close 关闭底层数据库连接。
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// Create 创建账号；不会在存储包内自动创建管理员。
func (s *Store) Create(name, password string, admin bool) (User, error) {
	display, key, err := normalizeName(name)
	if err != nil {
		return User{}, err
	}
	if err := validatePassword(password); err != nil {
		return User{}, err
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return User{}, fmt.Errorf("identity: hash password: %w", err)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return User{}, fmt.Errorf("identity: begin create user: %w", err)
	}
	defer tx.Rollback()

	res, err := tx.Exec(
		`INSERT INTO users (name, name_key, password_hash, admin, disabled)
		 VALUES (?, ?, ?, ?, 0)
		 ON CONFLICT(name_key) DO NOTHING`,
		display, key, string(hash), boolToInt(admin),
	)
	if err != nil {
		return User{}, fmt.Errorf("identity: create user: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return User{}, fmt.Errorf("identity: check create result: %w", err)
	}
	if affected == 0 {
		return User{}, ErrNameTaken
	}

	id, err := res.LastInsertId()
	if err != nil {
		return User{}, fmt.Errorf("identity: read new user id: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return User{}, fmt.Errorf("identity: commit create user: %w", err)
	}

	return User{ID: id, Name: display, Admin: admin, Disabled: false}, nil
}

// Login 校验凭据并签发不透明令牌；所有凭据失败均返回同一个错误。
func (s *Store) Login(name, password string) (User, string, error) {
	return s.login(name, password, false, "")
}

// LoginNode 校验管理员凭据并签发仅绑定 nodeID 的节点令牌。
// 普通账号、禁用账号或凭据错误均返回 ErrInvalidCredentials，且不创建会话。
func (s *Store) LoginNode(nodeID, name, password string) (User, string, error) {
	if strings.TrimSpace(nodeID) == "" {
		compareDummy(password)
		return User{}, "", ErrInvalidCredentials
	}
	return s.login(name, password, true, nodeID)
}

func (s *Store) login(name, password string, adminOnly bool, nodeID string) (User, string, error) {
	if password == "" || len(password) > 4096 {
		compareDummy(password)
		return User{}, "", ErrInvalidCredentials
	}
	_, key, nameErr := normalizeName(name)
	if nameErr != nil {
		compareDummy(password)
		return User{}, "", ErrInvalidCredentials
	}

	var (
		u            User
		passwordHash string
		admin        int
		disabled     int
	)
	err := s.db.QueryRow(
		`SELECT id, name, password_hash, admin, disabled FROM users WHERE name_key = ?`,
		key,
	).Scan(&u.ID, &u.Name, &passwordHash, &admin, &disabled)
	if errors.Is(err, sql.ErrNoRows) {
		// 不存在的账号同样执行 bcrypt，降低用户名枚举风险。
		compareDummy(password)
		return User{}, "", ErrInvalidCredentials
	}
	if err != nil {
		return User{}, "", fmt.Errorf("identity: load user for login: %w", err)
	}

	// 即使账号被禁用也先完成密码校验，保持统一的失败路径。
	upgrade, valid := checkStoredPassword(passwordHash, password)
	if !valid {
		return User{}, "", ErrInvalidCredentials
	}
	if disabled != 0 {
		return User{}, "", ErrInvalidCredentials
	}
	u.Admin = admin != 0
	if adminOnly && !u.Admin {
		return User{}, "", ErrInvalidCredentials
	}

	var upgradedHash string
	if upgrade {
		hash, hashErr := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if hashErr != nil {
			return User{}, "", fmt.Errorf("identity: hash migrated password: %w", hashErr)
		}
		upgradedHash = string(hash)
	}

	u.Disabled = false

	token, digest, err := newToken()
	if err != nil {
		return User{}, "", fmt.Errorf("identity: generate token: %w", err)
	}

	now := time.Now()
	nowUnix := now.Unix()
	expiresUnix := now.Add(Lifetime).Unix()

	tx, err := s.db.Begin()
	if err != nil {
		return User{}, "", fmt.Errorf("identity: begin login: %w", err)
	}
	defer tx.Rollback()

	var tokenHash []byte
	if nodeID == "" {
		tokenHash = digest[:]
	} else {
		tokenHash = nodeTokenHash(nodeID, digest)
	}

	// 在事务内重新检查密码哈希和禁用状态，避免与改密/禁用发生竞态。
	var currentHash string
	var currentDisabled int
	var currentAdmin int
	err = tx.QueryRow(
		`SELECT password_hash, admin, disabled FROM users WHERE id = ?`,
		u.ID,
	).Scan(&currentHash, &currentAdmin, &currentDisabled)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, "", ErrInvalidCredentials
	}
	if err != nil {
		return User{}, "", fmt.Errorf("identity: recheck user for login: %w", err)
	}
	if currentDisabled != 0 || currentHash != passwordHash {
		return User{}, "", ErrInvalidCredentials
	}
	if adminOnly && currentAdmin == 0 {
		return User{}, "", ErrInvalidCredentials
	}

	if upgrade {
		res, updateErr := tx.Exec(
			`UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ? AND disabled = 0`,
			upgradedHash, u.ID, passwordHash,
		)
		if updateErr != nil {
			return User{}, "", fmt.Errorf("identity: upgrade password hash: %w", updateErr)
		}
		affected, affectedErr := res.RowsAffected()
		if affectedErr != nil {
			return User{}, "", fmt.Errorf("identity: check password hash upgrade: %w", affectedErr)
		}
		if affected != 1 {
			return User{}, "", ErrInvalidCredentials
		}
	}

	// 清理所有已过期会话。
	if _, err := tx.Exec(`DELETE FROM sessions WHERE expires_at <= ?`, nowUnix); err != nil {
		return User{}, "", fmt.Errorf("identity: clean expired sessions: %w", err)
	}

	if _, err := tx.Exec(
		`INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
		 VALUES (?, ?, ?, ?)`,
		tokenHash, u.ID, nowUnix, expiresUnix,
	); err != nil {
		return User{}, "", fmt.Errorf("identity: create session: %w", err)
	}

	// 只保留该用户最近的若干会话，其余旧会话立即失效。
	if nodeID == "" {
		if _, err := tx.Exec(
			`DELETE FROM sessions
			 WHERE user_id = ?
			   AND length(token_hash) = ?
			   AND id NOT IN (
			       SELECT id FROM sessions
			       WHERE user_id = ? AND length(token_hash) = ?
			       ORDER BY created_at DESC, id DESC
			       LIMIT ?
			   )`,
			u.ID, webSessionHashLen, u.ID, webSessionHashLen, maxSessionsPerUser,
		); err != nil {
			return User{}, "", fmt.Errorf("identity: prune sessions: %w", err)
		}
	} else {
		// 节点会话按用户+节点单独限额，另设单用户节点会话全局上限，互不挤占网页会话。
		prefix := tokenHash[:nodeSessionKeyPrefixLen]
		if _, err := tx.Exec(
			`DELETE FROM sessions
			 WHERE user_id = ?
			   AND substr(token_hash, 1, ?) = ?
			   AND id NOT IN (
			       SELECT id FROM sessions
			       WHERE user_id = ? AND substr(token_hash, 1, ?) = ?
			       ORDER BY created_at DESC, id DESC
			       LIMIT ?
			   )`,
			u.ID, nodeSessionKeyPrefixLen, prefix,
			u.ID, nodeSessionKeyPrefixLen, prefix, maxNodeSessionsPerNode,
		); err != nil {
			return User{}, "", fmt.Errorf("identity: prune node sessions: %w", err)
		}
		if _, err := tx.Exec(
			`DELETE FROM sessions
			 WHERE user_id = ?
			   AND length(token_hash) = ?
			   AND id NOT IN (
			       SELECT id FROM sessions
			       WHERE user_id = ? AND length(token_hash) = ?
			       ORDER BY created_at DESC, id DESC
			       LIMIT ?
			   )`,
			u.ID, nodeSessionHashLen, u.ID, nodeSessionHashLen, maxNodeSessionsPerUser,
		); err != nil {
			return User{}, "", fmt.Errorf("identity: prune global node sessions: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return User{}, "", fmt.Errorf("identity: commit login: %w", err)
	}
	return u, token, nil
}

// Resolve 根据令牌返回当前有效用户；令牌无效、过期或账号禁用均拒绝。
func (s *Store) Resolve(token string) (User, error) {
	if token == "" {
		return User{}, ErrInvalidToken
	}
	digest := sha256.Sum256([]byte(token))
	return s.resolveByHash(digest[:], false)
}

// ResolveNode 解析节点令牌；令牌必须属于该 nodeID，且对应账号仍为未禁用管理员。
func (s *Store) ResolveNode(nodeID, token string) (User, error) {
	if strings.TrimSpace(nodeID) == "" || token == "" {
		return User{}, ErrInvalidToken
	}
	digest := sha256.Sum256([]byte(token))
	return s.resolveByHash(nodeTokenHash(nodeID, digest), true)
}

func (s *Store) resolveByHash(tokenHash []byte, requireAdmin bool) (User, error) {
	var (
		u        User
		admin    int
		disabled int
		expires  int64
	)
	err := s.db.QueryRow(
		`SELECT u.id, u.name, u.admin, u.disabled, s.expires_at
		 FROM sessions AS s
		 JOIN users AS u ON u.id = s.user_id
		 WHERE s.token_hash = ?`,
		tokenHash,
	).Scan(&u.ID, &u.Name, &admin, &disabled, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrInvalidToken
	}
	if err != nil {
		return User{}, fmt.Errorf("identity: resolve session: %w", err)
	}

	u.Admin = admin != 0
	u.Disabled = disabled != 0

	if disabled != 0 || (requireAdmin && admin == 0) || expires <= time.Now().Unix() {
		// 惰性清理失效令牌。
		_, _ = s.db.Exec(`DELETE FROM sessions WHERE token_hash = ?`, tokenHash)
		return User{}, ErrInvalidToken
	}
	return u, nil
}

// Logout 吊销令牌；令牌不存在时视为已退出，返回 nil。
func (s *Store) Logout(token string) error {
	if token == "" {
		return nil
	}
	digest := sha256.Sum256([]byte(token))
	return s.logoutByHash(digest[:])
}

// LogoutNode 吊销指定节点的节点令牌；不会影响网页会话或其他节点的会话。
func (s *Store) LogoutNode(nodeID, token string) error {
	if strings.TrimSpace(nodeID) == "" || token == "" {
		return nil
	}
	digest := sha256.Sum256([]byte(token))
	return s.logoutByHash(nodeTokenHash(nodeID, digest))
}

func (s *Store) logoutByHash(tokenHash []byte) error {
	if _, err := s.db.Exec(`DELETE FROM sessions WHERE token_hash = ?`, tokenHash); err != nil {
		return fmt.Errorf("identity: logout: %w", err)
	}
	return nil
}

// ChangePassword 校验旧密码后更新密码，并立即吊销该用户的全部会话。
func (s *Store) ChangePassword(id int64, oldPassword, newPassword string) error {
	if oldPassword == "" || len(oldPassword) > 4096 {
		return ErrInvalidCredentials
	}
	if err := validatePassword(newPassword); err != nil {
		return err
	}

	var (
		oldHash  string
		disabled int
	)
	err := s.db.QueryRow(
		`SELECT password_hash, disabled FROM users WHERE id = ?`,
		id,
	).Scan(&oldHash, &disabled)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("identity: load user for password change: %w", err)
	}

	if _, valid := checkStoredPassword(oldHash, oldPassword); !valid {
		return ErrInvalidCredentials
	}
	if disabled != 0 {
		return ErrInvalidCredentials
	}

	newHash, err := bcrypt.GenerateFromPassword([]byte(newPassword), bcrypt.DefaultCost)
	if err != nil {
		return fmt.Errorf("identity: hash new password: %w", err)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("identity: begin password change: %w", err)
	}
	defer tx.Rollback()

	var (
		currentHash     string
		currentDisabled int
	)
	err = tx.QueryRow(
		`SELECT password_hash, disabled FROM users WHERE id = ?`,
		id,
	).Scan(&currentHash, &currentDisabled)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("identity: recheck user for password change: %w", err)
	}
	if currentDisabled != 0 || currentHash != oldHash {
		return ErrInvalidCredentials
	}

	res, err := tx.Exec(
		`UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?`,
		string(newHash), id, oldHash,
	)
	if err != nil {
		return fmt.Errorf("identity: update password: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("identity: check password update: %w", err)
	}
	if affected != 1 {
		return ErrInvalidCredentials
	}

	// 修改密码后立即吊销全部会话。
	if _, err := tx.Exec(`DELETE FROM sessions WHERE user_id = ?`, id); err != nil {
		return fmt.Errorf("identity: revoke sessions after password change: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("identity: commit password change: %w", err)
	}
	return nil
}

// List 返回所有账号，包括已禁用账号；结果不包含任何凭据。
func (s *Store) List() ([]User, error) {
	rows, err := s.db.Query(`SELECT id, name, admin, disabled FROM users ORDER BY id ASC`)
	if err != nil {
		return nil, fmt.Errorf("identity: list users: %w", err)
	}
	defer rows.Close()

	users := make([]User, 0)
	for rows.Next() {
		var (
			u        User
			admin    int
			disabled int
		)
		if err := rows.Scan(&u.ID, &u.Name, &admin, &disabled); err != nil {
			return nil, fmt.Errorf("identity: scan user: %w", err)
		}
		u.Admin = admin != 0
		u.Disabled = disabled != 0
		users = append(users, u)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("identity: iterate users: %w", err)
	}
	return users, nil
}

// Disable 仅允许未禁用的管理员禁用或启用其他账号；禁用时立即吊销目标会话。
func (s *Store) Disable(actorID, targetID int64, disabled bool) error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("identity: begin disable: %w", err)
	}
	defer tx.Rollback()

	var (
		isAdmin       int
		actorDisabled int
	)
	err = tx.QueryRow(
		`SELECT admin, disabled FROM users WHERE id = ?`,
		actorID,
	).Scan(&isAdmin, &actorDisabled)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return fmt.Errorf("identity: load actor: %w", err)
	}
	if isAdmin == 0 || actorDisabled != 0 {
		return ErrForbidden
	}
	if disabled && actorID == targetID {
		return ErrCannotDisableSelf
	}

	res, err := tx.Exec(
		`UPDATE users SET disabled = ? WHERE id = ?`,
		boolToInt(disabled), targetID,
	)
	if err != nil {
		return fmt.Errorf("identity: update disabled state: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("identity: check disabled update: %w", err)
	}
	if affected == 0 {
		return ErrNotFound
	}

	// 禁用立即生效；重新启用不会恢复此前被吊销的旧会话。
	if disabled {
		if _, err := tx.Exec(`DELETE FROM sessions WHERE user_id = ?`, targetID); err != nil {
			return fmt.Errorf("identity: revoke disabled user sessions: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("identity: commit disable: %w", err)
	}
	return nil
}

// normalizeName 去除首尾空白并生成大小写不敏感的唯一键。
func normalizeName(name string) (display string, key string, err error) {
	display = strings.TrimSpace(name)
	if display == "" || !utf8.ValidString(display) {
		return "", "", ErrInvalidName
	}
	for _, r := range display {
		if unicode.IsControl(r) {
			return "", "", ErrInvalidName
		}
	}
	return display, strings.ToLower(display), nil
}

// validatePassword 限制密码长度为 10..72 字节，符合 bcrypt 的能力边界。
func validatePassword(password string) error {
	if n := len(password); n < 10 || n > 72 {
		return ErrInvalidPassword
	}
	return nil
}

// newToken 生成 32 字节随机令牌，并返回其 base64url 文本与 SHA-256 摘要。
func newToken() (string, [sha256.Size]byte, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", [sha256.Size]byte{}, err
	}
	token := base64.RawURLEncoding.EncodeToString(raw[:])
	return token, sha256.Sum256([]byte(token)), nil
}

// nodeTokenHash 生成 65 字节的节点会话存储键：标记 + SHA-256(nodeID) + SHA-256(token)。
// 与网页会话的 32 字节摘要长度不同，因此两类入口的令牌无法互相解析或注销。
func nodeTokenHash(nodeID string, digest [sha256.Size]byte) []byte {
	nodeDigest := sha256.Sum256([]byte(nodeID))
	out := make([]byte, 0, nodeSessionHashLen)
	out = append(out, nodeSessionHashTag)
	out = append(out, nodeDigest[:]...)
	out = append(out, digest[:]...)
	return out
}

func compareDummy(password string) {
	if dummyHash != nil {
		_ = bcrypt.CompareHashAndPassword(dummyHash, []byte(password))
	}
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

// fileDSN 构造 SQLite 文件 URI，并通过驱动参数保证每个连接的 PRAGMA 设置。
func fileDSN(absPath string) string {
	slash := filepath.ToSlash(absPath)
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	u := url.URL{Scheme: "file", Path: slash}
	u.RawQuery = "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_txlock=immediate"
	return u.String()
}

func addPragmas(dsn string) string {
	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	return dsn + sep + "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_txlock=immediate"
}
