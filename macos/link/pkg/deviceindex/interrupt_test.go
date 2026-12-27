package deviceindex

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Inject a disconnect exactly when the final name appears on the target.
type afterPublish struct {
	context.Context
	dst    string
	cancel context.CancelFunc
}

func (c afterPublish) Err() error {
	if _, err := os.Stat(c.dst); err == nil {
		c.cancel()
	}
	return c.Context.Err()
}
func TestDisconnectAfterCommit(t *testing.T) {
	c, d, dest := writablePair(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	must(t, d.Upload(ctx, "", "report.txt", 5, strings.NewReader("hello")))
	a := act(t, d, "report.txt", "move")
	a.To = dest.ID
	e := c.Apply(afterPublish{ctx, filepath.Join(dest.Root, a.Name), cancel}, d, a)
	if e != ErrPartial {
		t.Fatal(e)
	}
	content(t, d, a.Name, "hello")
	content(t, dest, a.Name, "hello")
	bin, e := d.Trash()
	must(t, e)
	if len(bin) > 0 {
		t.Fatal("unexpected source recycle", bin)
	}
}
func TestReadOnlySourceCopy(t *testing.T) {
	c, d, dest := writablePair(t)
	ctx := context.Background()
	must(t, d.Upload(ctx, "", "notes.txt", 5, strings.NewReader("hello")))
	d.Writable = false
	a := act(t, d, "notes.txt", "copy")
	a.To = dest.ID
	must(t, c.Apply(ctx, d, a))
	content(t, d, "notes.txt", "hello")
	content(t, dest, "notes.txt", "hello")
	a = act(t, dest, "notes.txt", "move")
	a.To = d.ID
	a.Name = "new.txt"
	if c.Apply(ctx, dest, a) != ErrDenied {
		t.Fatal("read-only destination accepted")
	}
	content(t, dest, "notes.txt", "hello")
}
