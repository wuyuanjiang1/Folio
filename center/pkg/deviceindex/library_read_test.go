package deviceindex

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLibraryLivePagesAndReads(t *testing.T) {
	_, d := fixture(t)
	ctx := context.Background()
	root := filepath.Join(d.Root, "照片")
	must(t, os.Mkdir(root, 0700))
	for i := 0; i < 61; i++ {
		must(t, os.WriteFile(filepath.Join(root, fmt.Sprintf("%02d.txt", i)), []byte("abcdef"), 0600))
	}
	must(t, os.WriteFile(filepath.Join(root, ".不可见"), nil, 0600))
	must(t, os.Symlink(filepath.Join(root, "01.txt"), filepath.Join(root, "链接")))
	must(t, d.Refresh(ctx))
	first, total, token, err := d.LibraryFolder(ctx, "照片", 0, 60, "")
	must(t, err)
	if len(first) != 60 || total != 61 || len(token) != 64 {
		t.Fatal(total, len(first), token)
	}
	last, _, token2, err := d.LibraryFolder(ctx, "照片", 60, 60, token)
	must(t, err)
	if len(last) != 1 || last[0].Path != "照片/60.txt" || token2 != token {
		t.Fatal(last, token2)
	}
	if _, _, _, err := d.LibraryFolder(ctx, "照片", 60, 60, ""); !errors.Is(err, ErrPath) {
		t.Fatal("offset without revision", err)
	}
	e := first[0]
	out, err := d.LibraryChunk(ctx, e.Path, e.Size, e.Modified, 2, 3)
	must(t, err)
	if string(out) != "cde" {
		t.Fatalf("chunk=%q", out)
	}
	must(t, os.WriteFile(filepath.Join(root, "00.txt"), []byte("longer value"), 0600))
	if _, _, _, err := d.LibraryFolder(ctx, "照片", 60, 60, token); !errors.Is(err, ErrConflict) {
		t.Fatal("mixed directory versions", err)
	}
	if _, err = d.LibraryChunk(ctx, e.Path, e.Size, e.Modified, 0, 6); err == nil {
		t.Fatal("stale version")
	}
	for _, p := range []string{"..", "../outside", "照片/链接", "照片/.不可见", "照片//00.txt", strings.Repeat("a", 4097)} {
		if _, _, _, err := d.LibraryFolder(ctx, p, 0, 60, ""); err == nil {
			t.Fatal("unsafe directory", p)
		}
	}
	must(t, os.Remove(filepath.Join(d.Root, Marker)))
	if _, _, _, err := d.LibraryFolder(ctx, "照片", 0, 60, ""); err == nil {
		t.Fatal("detached mount")
	}
}
