package link

import (
	"github.com/pkg/sftp"
	"os"
)

func (m *volumeSet) StatVFS(req *sftp.Request) (*sftp.StatVFS, error) {
	label, rel, err := splitVolume(req.Filepath)
	v := m.roots[label]
	if err != nil || v == nil || rel != "" {
		return nil, os.ErrPermission
	}
	st, e := diskStats(v.r.Root.Name())
	if st != nil && !v.write {
		st.Flag |= 1
	}
	return st, e
}
func (a *share) StatVFS(req *sftp.Request) (*sftp.StatVFS, error) {
	if req.Filepath != "/" {
		return nil, os.ErrPermission
	}
	st, e := diskStats(a.r.Root.Name())
	if st != nil && !a.write {
		st.Flag |= 1
	}
	return st, e
}
