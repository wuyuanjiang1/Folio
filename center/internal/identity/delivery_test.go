package identity

import (
	"fmt"
	"testing"
)

func TestDeliveryProofRequiresOriginalAdminSession(t *testing.T) {
	s := newNodeTestStore(t)
	const pw = "delivery-test-temporary-1234"
	admin, e := s.Create("outbox", pw, true)
	if e != nil {
		t.Fatal(e)
	}
	owner := fmt.Sprintf("account/%d", admin.ID)
	_, token, e := s.Login(admin.Name, pw)
	if e != nil {
		t.Fatal(e)
	}
	_, nodeToken, e := s.LoginNode("nodeA", admin.Name, pw)
	if e != nil {
		t.Fatal(e)
	}
	web, node := DeliveryProof("", token), DeliveryProof("nodeA", nodeToken)
	if !s.DeliverySession(owner, "", web) || !s.DeliverySession(owner, "nodeA", node) {
		t.Fatal("initial authorization")
	}
	for _, bad := range [][3]string{
		{owner, "", node}, {owner, "nodeA", web}, {owner, "nodeB", node}, {"account/999", "", web},
		{owner, "", token}, {owner, "nodeA", nodeToken}, {owner, "", DeliveryProof("", nodeToken)},
		{owner, "nodeA", DeliveryProof("nodeA", token)},
	} {
		if s.DeliverySession(bad[0], bad[1], bad[2]) {
			t.Fatal("accepted a different principal")
		}
	}
	if _, e = s.Resolve(web); e == nil {
		t.Fatal("proof is a bearer token")
	}
	if e = s.Logout(token); e != nil {
		t.Fatal(e)
	}
	if s.DeliverySession(owner, "", web) || !s.DeliverySession(owner, "nodeA", node) {
		t.Fatal("web logout not isolated")
	}
	if e = s.LogoutNode("nodeA", nodeToken); e != nil {
		t.Fatal(e)
	}
	if s.DeliverySession(owner, "nodeA", node) {
		t.Fatal("node logout ignored")
	}
}
