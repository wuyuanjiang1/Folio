package deviceindex

import (
	"github.com/pkg/sftp"
	"math"
	"os"
)

type Space struct {
	ReadOnly bool   `json:"readOnly,omitempty"`
	Path     string `json:"path"`
	Total    uint64 `json:"total"`
	Free     uint64 `json:"free"`
	Disk     int    `json:"disk"`
}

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
func asSpace(st *sftp.StatVFS, name string, disks map[uint64]int) (Space, bool) {
	if st == nil {
		return Space{}, false
	}
	unit := st.Frsize
	if unit == 0 {
		unit = st.Bsize
	}
	if unit == 0 || st.Blocks == 0 || st.Blocks > math.MaxUint64/unit || st.Bavail > st.Blocks {
		return Space{}, false
	}
	id := disks[st.Fsid]
	if id == 0 {
		id = len(disks) + 1
		disks[st.Fsid] = id
	}
	return Space{st.Flag&1 != 0, name, st.Blocks * unit, st.Bavail * unit, id}, true
}
func (d *Device) updateSpace(r *storage, s *snapshot) {
	disks := map[uint64]int{}
	add := func(st *sftp.StatVFS, name string) {
		if sp, ok := asSpace(st, name, disks); ok {
			s.Spaces = append(s.Spaces, sp)
		}
	}
	if r.client == nil {
		st, _ := diskStats(r.Root.Name())
		add(st, "")
		return
	}
	// Synthetic top-level folders have the labelDir timestamp.
	if d.remote.spec.Kind == "agent" && len(s.Entries) > 0 && s.Entries[0].Dir && s.Entries[0].Modified.Unix() == 1 {
		for _, e := range s.Entries {
			if !e.Dir || e.Modified.Unix() != 1 || !safe(e.Path) {
				continue
			}
			st, err := r.client.StatVFS(r.at(e.Path))
			if err != nil && len(s.Spaces) == 0 {
				return
			}
			add(st, e.Path)
			if len(s.Spaces) >= 128 {
				break
			}
		}
		return
	}
	st, _ := r.client.StatVFS(r.base)
	add(st, "")
}
