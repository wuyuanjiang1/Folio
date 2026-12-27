package deviceindex

import (
	"context"
	"errors"
	"testing"
)

func OpenFixtureHub(t *testing.T) (*Catalog, Link) {
	t.Setenv("CR_LINK_LISTEN", "127.0.0.1:0")
	cat := &Catalog{}
	if err := cat.initHub(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := cat.hub.listen(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cat.hub.listener.Close() })
	code, _, err := cat.Invite("Fixture", cat.hub.listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	var l Link
	if err = l.ServeEmpty(context.Background(), code, func(Link) error { return ErrBusy }, func() {}); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	return cat, l
}
