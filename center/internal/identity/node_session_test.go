package identity

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func newNodeTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func countSessions(t *testing.T, s *Store) int {
	t.Helper()
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestNodeLoginAndNonAdminRejected(t *testing.T) {
	s := newNodeTestStore(t)
	admin, err := s.Create("fiction-node-admin", "node-admin-pass-1", true)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := s.Create("fiction-node-reader", "node-reader-pass-1", false)
	if err != nil {
		t.Fatal(err)
	}

	u, tok, err := s.LoginNode("node-alpha-1", admin.Name, "node-admin-pass-1")
	if err != nil || u.ID != admin.ID || !u.Admin || tok == "" {
		t.Fatalf("admin node login failed: u=%+v err=%v", u, err)
	}
	got, err := s.ResolveNode("node-alpha-1", tok)
	if err != nil || got.ID != admin.ID {
		t.Fatalf("ResolveNode failed: %+v %v", got, err)
	}

	// 空 nodeID 必检。
	for _, empty := range []string{"", "   ", "\t\n"} {
		if _, _, err := s.LoginNode(empty, admin.Name, "node-admin-pass-1"); err == nil {
			t.Fatalf("empty nodeID %q accepted on login", empty)
		}
		if _, err := s.ResolveNode(empty, tok); !errors.Is(err, ErrInvalidToken) {
			t.Fatalf("empty nodeID %q resolve err=%v, want ErrInvalidToken", empty, err)
		}
	}

	// 普通账号拒绝且不创建会话。
	before := countSessions(t, s)
	if _, _, err := s.LoginNode("node-alpha-1", reader.Name, "node-reader-pass-1"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("non-admin login err=%v, want ErrInvalidCredentials", err)
	}
	// 错误密码与不存在用户同样拒绝。
	if _, _, err := s.LoginNode("node-alpha-1", admin.Name, "wrong-password-xyz"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("bad password err=%v", err)
	}
	if _, _, err := s.LoginNode("node-alpha-1", "fiction-nobody", "wrong-password-xyz"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("missing user err=%v", err)
	}
	if after := countSessions(t, s); after != before {
		t.Fatalf("failed logins created sessions: before=%d after=%d", before, after)
	}
}

func TestNodeCrossScopeAndEntryIsolation(t *testing.T) {
	s := newNodeTestStore(t)
	admin, err := s.Create("fiction-iso-admin", "isolation-pass-123", true)
	if err != nil {
		t.Fatal(err)
	}

	_, webTok, err := s.Login(admin.Name, "isolation-pass-123")
	if err != nil {
		t.Fatal(err)
	}
	_, nodeTok, err := s.LoginNode("node-iso-a", admin.Name, "isolation-pass-123")
	if err != nil {
		t.Fatal(err)
	}

	// 跨节点拒绝。
	if _, err := s.ResolveNode("node-iso-b", nodeTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("cross-node resolve err=%v", err)
	}
	// 跨入口隔离：节点令牌不能用于网页入口，网页令牌不能用于节点入口。
	if _, err := s.Resolve(nodeTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("node token accepted by web Resolve: %v", err)
	}
	if _, err := s.ResolveNode("node-iso-a", webTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("web token accepted by ResolveNode: %v", err)
	}
	if err := s.LogoutNode("node-iso-b", nodeTok); err != nil {
		t.Fatal(err)
	}
	if err := s.LogoutNode("node-iso-a", webTok); err != nil {
		t.Fatal(err)
	}
	// 跨入口 Logout 同样不能互相吊销。
	if err := s.Logout(nodeTok); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveNode("node-iso-a", nodeTok); err != nil {
		t.Fatalf("node token revoked by wrong-scope calls: %v", err)
	}
	if err := s.LogoutNode("node-iso-a", nodeTok); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveNode("node-iso-a", nodeTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatal("LogoutNode did not revoke node token")
	}
	if _, err := s.Resolve(webTok); err != nil {
		t.Fatalf("web session affected by node logout: %v", err)
	}

	// 网页与节点会话上限分别计算：各自保持 8 个有效会话，互不挤占。
	webToks := []string{webTok}
	nodeToks := []string{nodeTok}
	for i := 0; i < 12; i++ {
		_, w, err := s.Login(admin.Name, "isolation-pass-123")
		if err != nil {
			t.Fatal(err)
		}
		_, n, err := s.LoginNode("node-iso-a", admin.Name, "isolation-pass-123")
		if err != nil {
			t.Fatal(err)
		}
		webToks = append(webToks, w)
		nodeToks = append(nodeToks, n)
	}
	countLiveWeb := 0
	for _, tok := range webToks {
		if _, err := s.Resolve(tok); err == nil {
			countLiveWeb++
		}
	}
	countLiveNode := 0
	for _, tok := range nodeToks {
		if _, err := s.ResolveNode("node-iso-a", tok); err == nil {
			countLiveNode++
		}
	}
	if countLiveWeb != maxSessionsPerUser || countLiveNode != maxNodeSessionsPerNode {
		t.Fatalf("separate limits broken: web=%d node=%d", countLiveWeb, countLiveNode)
	}
}

func TestNodeExpiryLogoutPasswordDisableAndLimits(t *testing.T) {
	s := newNodeTestStore(t)
	admin, err := s.Create("fiction-life-admin", "lifecycle-pass-123", true)
	if err != nil {
		t.Fatal(err)
	}
	otherAdmin, err := s.Create("fiction-second-admin", "second-admin-pass-123", true)
	if err != nil {
		t.Fatal(err)
	}

	// 同节点同用户超过 8 个会话只保留最近 8 个。
	toks := make([]string, 10)
	for i := range toks {
		_, toks[i], err = s.LoginNode("node-limit-x", admin.Name, "lifecycle-pass-123")
		if err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := s.Login(admin.Name, "lifecycle-pass-123"); err != nil {
		t.Fatal(err)
	}
	alive := 0
	for _, tok := range toks {
		if _, err := s.ResolveNode("node-limit-x", tok); err == nil {
			alive++
		}
	}
	if alive != maxNodeSessionsPerNode {
		t.Fatalf("alive node sessions=%d, want %d", alive, maxNodeSessionsPerNode)
	}

	// 过期拒绝。
	if _, err := s.db.Exec(`UPDATE sessions SET expires_at = ?`, time.Now().Add(-time.Minute).Unix()); err != nil {
		t.Fatal(err)
	}
	for _, tok := range toks {
		if _, err := s.ResolveNode("node-limit-x", tok); !errors.Is(err, ErrInvalidToken) {
			t.Fatalf("expired node token err=%v", err)
		}
	}

	// 改密吊销网页和节点全部会话，但旧密码失效、新密码可登录。
	wTok, nTok := "", ""
	if _, wTok, err = s.Login(admin.Name, "lifecycle-pass-123"); err != nil {
		t.Fatal(err)
	}
	if _, nTok, err = s.LoginNode("node-life-y", admin.Name, "lifecycle-pass-123"); err != nil {
		t.Fatal(err)
	}
	if err := s.ChangePassword(admin.ID, "lifecycle-pass-123", "lifecycle-pass-new-456"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Resolve(wTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatal("password change did not revoke web token")
	}
	if _, err := s.ResolveNode("node-life-y", nTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatal("password change did not revoke node token")
	}
	if _, _, err := s.LoginNode("node-life-y", admin.Name, "lifecycle-pass-123"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatal("old password still works for node login")
	}
	if _, nTok, err = s.LoginNode("node-life-y", admin.Name, "lifecycle-pass-new-456"); err != nil {
		t.Fatal(err)
	}

	// 禁用立即吊销节点会话，重新启用也不恢复。
	if err := s.Disable(otherAdmin.ID, admin.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveNode("node-life-y", nTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatal("disable did not revoke node session")
	}
	if _, _, err := s.LoginNode("node-life-y", admin.Name, "lifecycle-pass-new-456"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatal("disabled admin logged into node")
	}
	if err := s.Disable(otherAdmin.ID, admin.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveNode("node-life-y", nTok); !errors.Is(err, ErrInvalidToken) {
		t.Fatal("re-enable revived node session")
	}

	// 持久化文件中不出现令牌或密码明文。
	path := t.TempDir() + "/node-fiction.db"
	diskStore, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer diskStore.Close()
	if _, err := diskStore.Create("fiction-disk-admin", "disk-fiction-pass-99", true); err != nil {
		t.Fatal(err)
	}
	_, plainTok, err := diskStore.LoginNode("node-disk-1", "fiction-disk-admin", "disk-fiction-pass-99")
	if err != nil {
		t.Fatal(err)
	}
	if err := diskStore.Close(); err != nil {
		t.Fatal(err)
	}
	// 确认 sqlite 记录可重开并解析。
	diskStore2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer diskStore2.Close()
	if _, err := diskStore2.ResolveNode("node-disk-1", plainTok); err != nil {
		t.Fatalf("node session did not survive reopen: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), plainTok) || strings.Contains(string(raw), "disk-fiction-pass-99") {
		t.Fatal("cleartext token or password found in sqlite file")
	}
}
