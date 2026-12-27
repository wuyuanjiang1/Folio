// Package deviceindex maintains an external catalog independent of Cloudreve's
// managed blobs. A failed or incomplete scan can never remove a known entry.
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
	Explorer bool      `json:"explorer,omitempty"`
	Spaces   []Space   `json:"spaces,omitempty"`
	Kind     string    `json:"kind,omitempty"`
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Online   bool      `json:"online"`
	Scanning bool      `json:"scanning"`
	Files    int       `json:"files"`
	Bytes    int64     `json:"bytes"`
	Last     time.Time `json:"last"`
	Writable bool      `json:"writable"`
}
type snapshot struct {
	Spaces   []Space
	Last     time.Time
	Entries  []Entry
	paths    map[string]int
	children map[string][]int
	files    int
	bytes    int64
}

func (s *snapshot) build() {
	s.paths = make(map[string]int, len(s.Entries))
	s.children = make(map[string][]int)
	for i, e := range s.Entries {
		s.paths[e.Path] = i
		parent := ""
		if j := strings.LastIndex(e.Path, "/"); j >= 0 {
			parent = e.Path[:j]
		}
		s.children[parent] = append(s.children[parent], i)
		if !e.Dir {
			s.files++
			s.bytes += e.Size
		}
	}
}

type Device struct {
	remote *remote
	Source
	cache            string
	mu               sync.RWMutex
	data             *snapshot
	online, scanning bool
	writer, scanLock sync.Mutex
}
type Catalog struct {
	hub      *Hub
	Devices  []*Device
	interval time.Duration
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
	cat := &Catalog{interval: time.Duration(c.IntervalSeconds) * time.Second}
	for _, src := range c.Devices {
		if !validID.MatchString(src.ID) || !filepath.IsAbs(src.Root) || src.Name == "" || cat.Find(src.ID) != nil {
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
		d := &Device{Source: src, cache: filepath.Join(c.Cache, fmt.Sprintf("%x.json", key)), data: &snapshot{}}
		if f, err := os.Open(d.cache); err == nil {
			var s snapshot
			if json.NewDecoder(f).Decode(&s) == nil {
				d.data = &s
			}
			f.Close()
		}
		d.data.build()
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
	for _, d := range c.Devices {
		go func() {
			for ctx.Err() == nil {
				d.Refresh(ctx)
				d.wait(ctx, c.interval)
			}
		}()
	}
}

func (d *Device) wait(ctx context.Context, interval time.Duration) {
	if d.WatchChanges && d.Info().Online && watch(ctx, d, interval) {
		return
	}
	select {
	case <-ctx.Done():
	case <-time.After(interval):
	}
}
func (d *Device) Info() Info {
	d.mu.RLock()
	defer d.mu.RUnlock()
	kind := ""
	if d.remote != nil {
		kind = d.remote.spec.Kind
	}
	return Info{false, d.data.Spaces, kind, d.ID, d.Name, d.online, d.scanning, d.data.files, d.data.bytes, d.data.Last, d.Writable}
}
func (d *Device) List(parent, q string, offset, limit int) ([]Entry, int) {
	d.mu.RLock()
	s := d.data
	d.mu.RUnlock()
	q = strings.ToLower(strings.TrimSpace(q))
	results := []Entry{}
	total := 0
	add := func(e Entry) {
		if total >= offset && len(results) < limit {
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
	var s *snapshot
	var err error
	if d.remote != nil {
		s, err = d.readRemote(ctx, "", false)
	} else {
		s, err = d.scan(ctx)
	}
	d.mu.Lock()
	d.scanning = false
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
		if strings.HasPrefix(e.Name(), ".") || e.Name() == "System Volume Information" || e.Name() == "$RECYCLE.BIN" {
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
		if !st.IsDir() && !st.Mode().IsRegular() {
			return nil
		}
		s.Entries = append(s.Entries, Entry{p, st.IsDir(), st.Size(), st.ModTime().UTC()})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := check(r.Root, d.ID); err != nil {
		return nil, err
	}
	// Verify that the original mount is still attached at the configured path.
	live, err := d.root()
	if err != nil {
		return nil, err
	}
	defer live.Close()
	a, err := r.Stat(".")
	if err != nil {
		return nil, err
	}
	b, err := live.Stat(".")
	if err != nil || !os.SameFile(a, b) {
		return nil, ErrChanged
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
	if !old.Last.IsZero() && len(old.Entries) == len(s.Entries) {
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
	s.build()
	f, err := os.CreateTemp(filepath.Dir(d.cache), ".scan-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if err = os.Rename(f.Name(), d.cache); err != nil {
		return nil, err
	}
	return s, nil
}

// Lookup never accepts arbitrary paths from the HTTP layer.
func (d *Device) Lookup(p string) (Entry, bool) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	i, ok := d.data.paths[p]
	if !ok || !d.online || d.data.Entries[i].Dir {
		return Entry{}, false
	}
	return d.data.Entries[i], true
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
