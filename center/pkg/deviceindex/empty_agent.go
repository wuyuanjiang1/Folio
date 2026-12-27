package deviceindex

import (
	"context"
	"io"
	"os"

	"github.com/pkg/sftp"
)

// emptyDevice is an in-memory directory. It deliberately has no filesystem,
// no mount enumeration and no StatVFS implementation.
type emptyDevice struct{}

func (emptyDevice) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	if req.Filepath != "/" {
		return nil, os.ErrNotExist
	}
	switch req.Method {
	case "Stat", "Lstat":
		return files{labelDir("/")}, nil
	case "List":
		return files{}, nil
	}
	return nil, os.ErrPermission
}
func (emptyDevice) Fileread(*sftp.Request) (io.ReaderAt, error)  { return nil, os.ErrPermission }
func (emptyDevice) Filewrite(*sftp.Request) (io.WriterAt, error) { return nil, os.ErrPermission }
func (emptyDevice) Filecmd(*sftp.Request) error                  { return os.ErrPermission }

// ServeEmpty registers a read-only device and keeps it online with zero roots.
// No local path or volume identifier is sent, even when the hub asks for it.
func (l *Link) ServeEmpty(ctx context.Context, code string, save func(Link) error, ready func()) error {
	if l.Folder != "" || l.Writable {
		return ErrDenied
	}
	empty := emptyDevice{}
	return l.serve(ctx, code, save, ready, sftp.Handlers{FileGet: empty, FilePut: empty, FileCmd: empty, FileList: empty})
}
