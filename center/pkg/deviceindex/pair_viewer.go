package deviceindex

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"github.com/pkg/sftp"
)

// PairOnly redeems an invitation without presenting any local filesystem.
// The device cannot read the catalog until an administrator explicitly
// grants it access. A later, separate confirmation can enable local shares.
func PairOnly(ctx context.Context, code string, save func(Link) error) error {
	if code == "" {
		return ErrUnpaired
	}
	complete := errors.New("registered")
	l := Link{Writable: true}
	err := l.serve(ctx, code, func(link Link) error {
		if err := save(link); err != nil {
			return err
		}
		return complete
	}, func() {}, sftp.Handlers{})
	if errors.Is(err, complete) {
		return nil
	}
	return err
}

// PublishDownload moves a fully received temporary file into place only
// when its name is still free. Both names must belong to the chosen folder.
func PublishDownload(temp, to string) error {
	if filepath.Dir(temp) != filepath.Dir(to) || !filepath.IsAbs(to) || filepath.Base(temp) == filepath.Base(to) {
		return ErrPath
	}
	parent, e := os.Open(filepath.Dir(to))
	if e != nil {
		return e
	}
	defer parent.Close()
	return noReplace(parent, filepath.Base(temp), parent, filepath.Base(to))
}
