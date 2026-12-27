package deviceindex

import (
	"path"
	"sort"
	"strings"
	"time"
)

// IndexQuery is the catalog search/list request used by the center library API.
// List=true lists direct children of Path on Device (Device=="" returns device roots).
// List=false searches by filename substring Q across indexed directories.
type IndexQuery struct {
	Q, Type, Device, Path string
	Offset, Limit         int
	List, Folders         bool
}

type IndexHit struct {
	shareTag string
	Device   *Device
	Entry    Entry
	Online   bool
	Last     time.Time
	Writable bool
}

type IndexResults struct {
	Items    []IndexHit
	Total    int
	Scanning bool
	Partial  bool
}

// A scoped agent exposes virtual ancestors and a set of disjoint, real
// directories. Build the intersection of the two grants once per session.
// The snapshot and its access rules always change under the same mutex.
type scopePolicy struct {
	Binding   string `json:",omitempty"`
	Scoped    bool
	Roots     map[string]byte
	Ancestors map[string]bool
}

func effectiveScope(disks []ManagedDisk, plan *DiskPlan) scopePolicy {
	if len(disks) == 0 && plan == nil {
		return scopePolicy{}
	}
	p := scopePolicy{Scoped: true, Roots: map[string]byte{}, Ancestors: map[string]bool{}}
	view := DiskSettings{Online: true, Pools: applyPlan(disks, plan)}
	for _, disk := range view.Effective() {
		if !disk.Enabled || !disk.Available {
			continue
		}
		for i, root := range disk.Roots {
			prefix := path.Join(disk.Name, strings.TrimPrefix(root, "/"))
			if !LibraryPath(prefix) {
				continue
			}
			mode := byte('r')
			if disk.Writable && disk.CanWrite && (disk.Limits == "" || disk.Limits[i] == 'w') {
				mode = 'w'
			}
			p.Roots[prefix] = mode
			for parent := pathDirOf(prefix); parent != ""; parent = pathDirOf(parent) {
				p.Ancestors[parent] = true
			}
		}
	}
	return p
}

func (p scopePolicy) mode(rel string) byte {
	if !p.Scoped {
		return 'w'
	}
	for rel != "" {
		if m := p.Roots[rel]; m != 0 {
			return m
		}
		rel = pathDirOf(rel)
	}
	return 0
}
func (p scopePolicy) allowsEntry(rel string, dir bool) bool {
	return rel == "" || !p.Scoped || dir && p.Ancestors[rel] || p.mode(rel) != 0
}
func (p scopePolicy) indexAllowedPath(rel string, dir bool) bool {
	return LibraryPath(rel) && p.allowsEntry(rel, dir)
}
func (p scopePolicy) writableTarget(rel string, dir bool) bool {
	return p.mode(rel) == 'w' && (dir && p.Scoped || !protectedContainer(rel))
}
func (d *Device) scopePolicy() scopePolicy {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.idx.scope
}
func (d *Device) readOnlyRoot() bool {
	p := d.scopePolicy()
	if !p.Scoped {
		return false
	}
	for _, m := range p.Roots {
		if m == 'w' {
			return false
		}
	}
	return true
}

// indexView takes an immutable snapshot. A slow search never holds the
// catalog, storage session, or publication lock while matching filenames.
type indexView struct {
	device                    *Device
	snap                      *snapshot
	scope                     scopePolicy
	online, scanning, retired bool
	epoch                     uint64
}

func (d *Device) indexView() indexView {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return indexView{d, d.data, d.idx.scope, d.online, d.scanning || d.idx.pending, d.idx.retired, d.idx.epoch}
}
func (v indexView) current() bool {
	d := v.device
	d.mu.RLock()
	defer d.mu.RUnlock()
	return !d.idx.retired && d.idx.epoch == v.epoch
}
func (v indexView) writable(e Entry) bool {
	if !v.online || !v.device.Writable || !v.scope.writableTarget(e.Path, e.Dir) {
		return false
	}
	if e.Path == "" && v.device.remote != nil && v.device.remote.spec.Kind == "agent" {
		// Multi-volume roots only contain labels. There is no physical
		// destination above those labels, even for writable shares.
		for _, i := range v.snap.children[""] {
			dir := v.snap.Entries[i]
			if dir.Dir && dir.Modified.Unix() == 1 {
				return false
			}
		}
	}
	for _, space := range v.snap.Spaces {
		if space.ReadOnly && (space.Path == "" || e.Path == space.Path || strings.HasPrefix(e.Path, space.Path+"/")) {
			return false
		}
	}
	return true
}
func (v indexView) hit(e Entry) IndexHit {
	return IndexHit{shareTag: v.scope.Binding, Device: v.device, Entry: e, Online: v.online, Last: v.snap.Last, Writable: v.writable(e)}
}

func (c *Catalog) IndexEntry(id, rel string) (IndexHit, bool) {
	d := c.Find(id)
	if d == nil || !LibraryPath(rel) {
		return IndexHit{}, false
	}
	v := d.indexView()
	if v.retired {
		return IndexHit{}, false
	}
	e := Entry{Dir: true, Modified: v.snap.Last}
	if rel != "" {
		i, ok := v.snap.paths[rel]
		if !ok {
			return IndexHit{}, false
		}
		e = v.snap.Entries[i]
		if !v.scope.allowsEntry(rel, e.Dir) {
			return IndexHit{}, false
		}
	}
	return v.hit(e), true
}

func (c *Catalog) SearchIndex(q IndexQuery) (IndexResults, error) {
	out := IndexResults{Items: []IndexHit{}}
	if q.Offset < 0 || q.Limit < 0 || q.Limit > 200 || !LibraryPath(q.Path) || len(q.Q) > 512 || q.Device == "" && q.Path != "" {
		return out, ErrPath
	}
	if q.Limit == 0 {
		q.Limit = 60
	}
	switch q.Type {
	case "", "all", "document", "image", "audio", "video", "folder", "archive", "other":
	default:
		return out, ErrPath
	}
	q.Q = strings.ToLower(strings.TrimSpace(q.Q))
	devices := c.All()
	if q.Device != "" {
		d := c.Find(q.Device)
		if d == nil {
			return out, ErrPath
		}
		devices = []*Device{d}
	} else {
		// All can return the backing slice of a standalone catalog.
		devices = append([]*Device(nil), devices...)
		sort.Slice(devices, func(i, j int) bool { return devices[i].ID < devices[j].ID })
	}
	for _, d := range devices {
		v := d.indexView()
		if v.retired {
			continue
		}
		s := v.snap
		out.Scanning = out.Scanning || v.scanning
		out.Partial = out.Partial || s.Partial
		add := func(e Entry) {
			if q.Folders && !e.Dir || !v.scope.allowsEntry(e.Path, e.Dir) {
				return
			}
			if q.Type != "" && q.Type != "all" {
				if e.Dir && q.Type != "folder" || !e.Dir && fileIndexType(e.Path) != q.Type {
					return
				}
			}
			if q.Q != "" && !strings.Contains(strings.ToLower(path.Base(e.Path)), q.Q) {
				return
			}
			if out.Total >= q.Offset && len(out.Items) < q.Limit {
				out.Items = append(out.Items, v.hit(e))
			}
			out.Total++
		}
		switch {
		case q.List && q.Device == "":
			add(Entry{Dir: true, Modified: s.Last})
		case q.List:
			for _, i := range s.children[q.Path] {
				add(s.Entries[i])
			}
		default:
			for _, e := range s.Entries {
				if q.Path == "" || strings.HasPrefix(e.Path, q.Path+"/") {
					add(e)
				}
			}
		}
		if !v.current() {
			return IndexResults{}, ErrChanged
		}
	}
	return out, nil
}

func fileIndexType(p string) string {
	switch strings.ToLower(path.Ext(p)) {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg", ".heic", ".heif", ".tif", ".tiff", ".raw", ".cr2", ".nef", ".dng", ".ico", ".avif":
		return "image"
	case ".mp4", ".mkv", ".mov", ".avi", ".webm", ".flv", ".wmv", ".m4v", ".mpg", ".mpeg", ".ts", ".m2ts":
		return "video"
	case ".mp3", ".flac", ".wav", ".ogg", ".m4a", ".aac", ".wma", ".opus", ".aiff":
		return "audio"
	case ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz", ".zst", ".tgz", ".iso", ".dmg", ".cab":
		return "archive"
	case ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".md", ".markdown", ".csv", ".rtf", ".odt", ".ods", ".odp", ".epub", ".mobi", ".pages", ".numbers", ".key", ".json", ".xml", ".yaml", ".yml", ".html", ".htm", ".go", ".py", ".js", ".css", ".c", ".cpp", ".h", ".hpp", ".rs", ".java", ".sh", ".ini", ".log":
		return "document"
	default:
		return "other"
	}
}
