package deviceindex

import (
	"os"
	"path"
)

// A move, restore or directory copy already validates every entry before
// publishing. Keep that metadata on the private writer, never on the shared
// SFTP server. This avoids walking the subtree a second time for indexing.
type relocationIndex struct {
	epoch     uint64
	root      string
	entries   []Entry
	bytes     int
	published bool
}

func (d *Device) captureRelocation(r *storage) {
	r.capture = &relocationIndex{epoch: d.indexView().epoch}
}

func (m *relocationIndex) begin(to string) {
	*m = relocationIndex{epoch: m.epoch}
	if LibraryPath(to) {
		m.root = to
	}
}

func (m *relocationIndex) record(rel string, st os.FileInfo) {
	if m.root == "" {
		return
	}
	p := path.Join(m.root, rel)
	if !LibraryPath(p) {
		return
	}
	m.bytes += len(p)
	if m.bytes > indexMaxPathBytes || len(m.entries) >= indexMaxEntries {
		// A large transfer must not turn into an unbounded metadata buffer.
		// The parent listing will mark the new directory as partially indexed.
		m.root = ""
		m.entries = nil
		return
	}
	m.entries = append(m.entries, Entry{Path: p, Dir: st.IsDir(), Size: st.Size(), Modified: st.ModTime().UTC()})
}

func (m *relocationIndex) include(v indexView, parent string, part *snapshot) {
	if !m.published || m.root == "" || m.epoch != v.epoch || pathDirOf(m.root) != parent {
		return
	}
	for _, e := range part.Entries {
		if e.Path != m.root || !e.Dir {
			continue
		}
		part.scanned[m.root] = true
		for _, child := range m.entries {
			if v.scope.indexAllowedPath(child.Path, child.Dir) {
				part.Entries = append(part.Entries, child)
				if child.Dir {
					part.scanned[child.Path] = true
				}
			}
		}
		return
	}
}
