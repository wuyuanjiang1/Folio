// Package deviceindex manages the device catalog. A failed or incomplete scan preserves known entries.
package deviceindex

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const Marker = ".cloudreve-device-id"

var validID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")
var ErrChanged = errors.New("device or file changed")

type Config struct {
	Cache           string
	IntervalSeconds int
	Devices         []Source
}
type Source struct {
	ID, Name, Root string
	WatchChanges   bool
	Writable       bool
}
type Entry struct {
	Path     string    `json:"path"`
	Dir      bool      `json:"dir"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}
type Info struct {
	Disks    []ManagedDisk `json:"disks,omitempty"`
	Explorer bool          `json:"explorer,omitempty"`
	Transfer bool          `json:"transfer,omitempty"`
	Spaces   []Space       `json:"spaces,omitempty"`
	Kind     string        `json:"kind,omitempty"`
	ID       string        `json:"id"`
	Name     string        `json:"name"`
	Online   bool          `json:"online"`
	Scanning bool          `json:"scanning"`
	Partial  bool          `json:"partial,omitempty"`
	Files    int           `json:"files"`
	Bytes    int64         `json:"bytes"`
	Last     time.Time     `json:"last"`
	Writable bool          `json:"writable"`
}
type snapshot struct {
	Spaces   []Space
	Last     time.Time
	Entries  []Entry
	Partial  bool            `json:",omitempty"`
	scanned  map[string]bool `json:"-"`
	self     *Entry          // metadata for the folder listed after a mutation
	paths    map[string]int
	children map[string][]int
	files    int
	bytes    int64
}

func (s *snapshot) build() { s.rebuild(false) }
func (s *snapshot) rebuild(validated bool) {
	s.files = 0
	s.bytes = 0
	cleanSpaces := make([]Space, 0, len(s.Spaces))
	for _, sp := range s.Spaces {
		if sp.Path == "" || valid(sp.Path) {
			cleanSpaces = append(cleanSpaces, sp)
		}
	}
	s.Spaces = cleanSpaces
	s.paths = make(map[string]int, len(s.Entries))
	s.children = make(map[string][]int)
	clean := s.Entries[:0]
	for _, e := range s.Entries {
		if !validated && (e.Path == "" || !LibraryPath(e.Path)) {
			continue
		}
		if _, ok := s.paths[e.Path]; ok {
			continue
		}
		i := len(clean)
		clean = append(clean, e)
		s.paths[e.Path] = i
		parent := pathDirOf(e.Path)
		s.children[parent] = append(s.children[parent], i)
		if !e.Dir {
			s.files++
			s.bytes += e.Size
		}
	}
	s.Entries = clean
}

type Device struct {
	remote *remote
	owner  *Catalog
	Source
	cache                       string
	mu                          sync.RWMutex
	data                        *snapshot
	online, scanning            bool
	writer, scanLock, cacheLock sync.Mutex
	idx                         deviceIndexState
}
type Catalog struct {
	hub     *Hub
	Devices []*Device
	idx     catalogIndexState
}

func Load(file string) (*Catalog, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var c Config
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return nil, err
	}
	if dec.Decode(new(any)) != io.EOF {
		return nil, errors.New("invalid JSON config")
	}
	cat, err := New(c)
	if err != nil {
		return nil, err
	}
	err = cat.initHub(filepath.Dir(file))
	if err != nil {
		return nil, err
	}
	return cat, nil
}
func New(c Config) (*Catalog, error) {
	if c.IntervalSeconds < 5 || c.IntervalSeconds > 86400 || !filepath.IsAbs(c.Cache) {
		return nil, errors.New("require absolute Cache, Devices, and IntervalSeconds in [5,86400]")
	}
	// Accept the legacy config fields so upgrades need no config rewrite.
	// IntervalSeconds and WatchChanges no longer schedule disk activity.
	cat := &Catalog{}
	for _, src := range c.Devices {
		if !validID.MatchString(src.ID) || !AllowedShareRoot(src.Root) || src.Name == "" || cat.Find(src.ID) != nil {
			return nil, fmt.Errorf("invalid or duplicate device %q", src.ID)
		}
		src.Root = filepath.Clean(src.Root)
		if src.Writable && filepath.Dir(src.Root) == src.Root {
			return nil, errors.New("refusing writable filesystem root")
		}
		for _, other := range cat.Devices {
			if (other.Writable || src.Writable) && (inside(src.Root, other.Root) || inside(other.Root, src.Root)) {
				return nil, errors.New("writable device roots must be disjoint")
			}
		}
		if rel, err := filepath.Rel(src.Root, c.Cache); err == nil && filepath.IsLocal(rel) {
			return nil, errors.New("cache must be outside the indexed folder")
		}
		key := sha256.Sum256([]byte(src.ID + "\x00" + src.Root))
		d := &Device{Source: src, owner: cat, cache: filepath.Join(c.Cache, fmt.Sprintf("%x.json", key)), data: &snapshot{}}
		loadDeviceSnapshot(d, d.cache)
		cat.Devices = append(cat.Devices, d)
	}
	if err := os.MkdirAll(c.Cache, 0700); err != nil {
		return nil, err
	}
	return cat, nil
}
func (c *Catalog) Find(id string) *Device {
	for _, d := range c.All() {
		if d.ID == id {
			return d
		}
	}
	return nil
}
func (c *Catalog) Start(ctx context.Context) {
	c.StartIndex(ctx)
	for _, d := range c.Devices {
		go d.connectIndex(ctx)
	}
}

func (d *Device) Info() Info {
	d.mu.RLock()
	info := Info{Spaces: d.data.Spaces, ID: d.ID, Name: d.Name, Online: d.online, Scanning: d.scanning || d.idx.pending, Partial: d.data.Partial, Files: d.data.files, Bytes: d.data.bytes, Last: d.data.Last, Writable: d.Writable}
	d.mu.RUnlock()
	if d.remote != nil {
		info.Kind = d.remote.spec.Kind
		if info.Writable {
			info.Writable = !d.readOnlyRoot()
		}
	}
	return info
}
func (d *Device) List(parent, q string, offset, limit int) ([]Entry, int) {
	if parent != "" && !LibraryPath(parent) {
		return []Entry{}, 0
	}
	pol := d.scopePolicy()
	if parent != "" && !pol.indexAllowedPath(parent, true) {
		return []Entry{}, 0
	}
	d.mu.RLock()
	s := d.data
	d.mu.RUnlock()
	q = strings.ToLower(strings.TrimSpace(q))
	results := []Entry{}
	total := 0
	add := func(e Entry) {
		if !pol.indexAllowedPath(e.Path, e.Dir) {
			return
		}
		if total >= offset && (limit <= 0 || len(results) < limit) {
			results = append(results, e)
		}
		total++
	}
	if q == "" {
		for _, i := range s.children[parent] {
			add(s.Entries[i])
		}
	} else {
		for _, e := range s.Entries {
			if (parent == "" || strings.HasPrefix(e.Path, parent+"/")) && strings.Contains(strings.ToLower(filepath.Base(e.Path)), q) {
				add(e)
			}
		}
	}
	return results, total
}
func check(r *os.Root, id string) error {
	st, err := r.Lstat(Marker)
	if err != nil || !st.Mode().IsRegular() || st.Size() > 128 {
		return ErrChanged
	}
	b, err := r.ReadFile(Marker)
	if err != nil || strings.TrimSpace(string(b)) != id {
		return ErrChanged
	}
	return nil
}
func (d *Device) root() (*storage, error) {
	if d.remote != nil {
		return d.remote.connect()
	}
	if !AllowedShareRoot(d.Root) {
		return nil, ErrDenied
	}
	r, err := os.OpenRoot(d.Root)
	if err != nil {
		return nil, err
	}
	if err = check(r, d.ID); err != nil {
		r.Close()
		return nil, err
	}
	return &storage{Root: r}, nil
}
func (d *Device) Refresh(ctx context.Context) error {
	if !d.scanLock.TryLock() {
		return nil
	}
	defer d.scanLock.Unlock()
	return d.refresh(ctx)
}
func (d *Device) refresh(ctx context.Context) error {
	d.mu.Lock()
	if d.scanning {
		d.mu.Unlock()
		return nil
	}
	d.scanning = true
	d.mu.Unlock()
	defer func() { d.mu.Lock(); d.scanning = false; d.mu.Unlock() }()
	if d.remote != nil {
		v := d.indexView()
		if v.retired {
			return ErrDenied
		}
		s, err := d.readFolder(ctx, "", v.scope)
		if err != nil {
			d.failedRoot(v.epoch, err)
			return err
		}
		if !d.publishRemote(v.epoch, s, false, false) {
			return ErrChanged
		}
		return nil
	}
	s, err := d.scan(ctx)
	d.mu.Lock()
	d.online = err == nil
	if err == nil {
		d.data = s
	}
	d.mu.Unlock()
	if err != nil {
		log.Printf("[device-index] %s: keeping last snapshot: %v", d.ID, err)
	}
	return err
}
func (d *Device) scan(ctx context.Context) (*snapshot, error) {
	r, err := d.root()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	s := &snapshot{}
	err = fs.WalkDir(r.FS(), ".", func(p string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if p == "." {
			return nil
		}
		if !utf8.ValidString(p) {
			return errors.New("invalid UTF-8 filename")
		}
		if !LibraryPath(p) {
			if e.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if e.Type()&os.ModeSymlink != 0 {
			return nil
		}
		st, err := e.Info()
		if err != nil {
			return err
		}
		if unsafeEntry(st) {
			if st.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		s.Entries = append(s.Entries, Entry{p, st.IsDir(), st.Size(), st.ModTime().UTC()})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := d.checkLive(r); err != nil {
		return nil, err
	}
	sort.Slice(s.Entries, func(i, j int) bool {
		a, b := s.Entries[i], s.Entries[j]
		if a.Dir != b.Dir {
			return a.Dir
		}
		return a.Path < b.Path
	})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	d.mu.RLock()
	old := d.data
	d.mu.RUnlock()
	if !old.Last.IsZero() && !old.Partial && len(old.Entries) == len(s.Entries) {
		same := true
		for i, e := range s.Entries {
			if e != old.Entries[i] {
				same = false
				break
			}
		}
		if same {
			copy := *old
			copy.Last = time.Now().UTC()
			return &copy, nil
		}
	}
	s.Last = time.Now().UTC()
	d.updateSpace(r, s)
	s.rebuild(true)
	if err := d.saveLocalSnapshot(s); err != nil {
		return nil, err
	}
	return s, nil
}

func (d *Device) saveLocalSnapshot(s *snapshot) error {
	f, err := os.CreateTemp(filepath.Dir(d.cache), ".scan-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), d.cache)
}

// Lookup never accepts arbitrary paths from the HTTP layer.
func (d *Device) Lookup(p string) (Entry, bool) {
	if !LibraryPath(p) || p == "" {
		return Entry{}, false
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	i, ok := d.data.paths[p]
	if !ok || !d.online || d.data.Entries[i].Dir {
		return Entry{}, false
	}
	e := d.data.Entries[i]
	if !d.idx.scope.allowsEntry(e.Path, e.Dir) {
		return Entry{}, false
	}
	return e, true
}
func (d *Device) Open(e Entry) (io.ReadSeekCloser, error) {
	current, ok := d.Lookup(e.Path)
	if !ok || current != e {
		return nil, ErrChanged
	}
	if d.remote != nil {
		return d.openRemote(e)
	}
	name, err := filepath.Localize(e.Path)
	if err != nil {
		return nil, err
	}
	r, err := d.root()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	for i := 0; i <= len(name); i++ {
		if i != len(name) && name[i] != filepath.Separator {
			continue
		}
		st, err := r.Lstat(name[:i])
		if err != nil || st.Mode()&os.ModeSymlink != 0 || i == len(name) && !st.Mode().IsRegular() {
			return nil, ErrChanged
		}
	}
	f, err := r.Open(name)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() != e.Size || !st.ModTime().Equal(e.Modified) {
		f.Close()
		return nil, ErrChanged
	}
	return f, nil
}
