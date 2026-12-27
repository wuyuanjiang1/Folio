//go:build !without_winfsp

package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/pkg/sftp"
	"github.com/winfsp/cgofuse/fuse"
	di "isletdrive.local/windows/internal/link"
)

// Explorer only caches names/attributes for a few seconds. File content is
// read by offset through the hub, without a local copy or writeback cache.
type driveNode struct {
	local, remote string
	attr          fuse.Stat_t
}

func (n driveNode) dir() bool { return n.attr.Mode&fuse.S_IFDIR != 0 }

type dirSnapshot struct {
	nodes  []driveNode
	lookup map[string]int
	at     time.Time
}
type openedFile struct {
	node driveNode
	f    *sftp.File
}
type deviceDrive struct {
	fuse.FileSystemBase
	cl      *sftp.Client
	ready   chan struct{}
	root    driveNode
	dirMu   sync.Mutex
	dirs    map[string]*dirSnapshot
	space   fuse.Statfs_t
	spaceAt time.Time
	spaceMu sync.Mutex
	mu      sync.Mutex
	files   map[uint64]openedFile
	next    uint64
}

func driveAttr(dir bool, size int64, mtime time.Time) fuse.Stat_t {
	if mtime.Unix() <= 1 {
		mtime = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	}
	ts := fuse.NewTimespec(mtime)
	mode := uint32(fuse.S_IFREG | 0400)
	if dir {
		mode = fuse.S_IFDIR | 0500
		size = 0
	}
	return fuse.Stat_t{Mode: mode, Nlink: 1, Size: size, Blocks: (size + 511) / 512, Blksize: 4096, Atim: ts, Mtim: ts, Ctim: ts, Birthtim: ts}
}
func newDeviceDrive(cl *sftp.Client) *deviceDrive {
	return &deviceDrive{cl: cl, ready: make(chan struct{}), root: driveNode{"/", "/", driveAttr(true, 0, time.Now())}, dirs: make(map[string]*dirSnapshot), files: make(map[uint64]openedFile)}
}
func (d *deviceDrive) Init() { close(d.ready) }
func (d *deviceDrive) Statfs(_ string, st *fuse.Statfs_t) int {
	d.spaceMu.Lock()
	defer d.spaceMu.Unlock()
	if time.Since(d.spaceAt) > 30*time.Second {
		info, err := d.cl.StatVFS("/")
		if err == nil {
			d.space = fuse.Statfs_t{Bsize: 4096, Frsize: 4096, Blocks: info.Blocks, Bfree: info.Bfree, Bavail: info.Bavail, Namemax: 255, Flag: 1}
		}
		d.spaceAt = time.Now()
	}
	*st = d.space
	if st.Bsize == 0 {
		st.Bsize = 4096
		st.Frsize = 4096
		st.Namemax = 255
	}
	return 0
}
func displayFileName(name string, used map[string]int) string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, name)
	if !filepath.IsLocal(name) {
		name = "_" + name
	}
	base := name
	ext := path.Ext(name)
	for n := 2; ; n++ {
		if _, found := used[strings.ToUpper(name)]; !found {
			return name
		}
		name = fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(base, ext), n, ext)
	}
}
func (d *deviceDrive) list(parent driveNode, refresh bool) (*dirSnapshot, int) {
	d.dirMu.Lock()
	defer d.dirMu.Unlock()
	age := 4 * time.Second
	if refresh {
		age = 400 * time.Millisecond
	}
	if s := d.dirs[parent.remote]; s != nil && time.Since(s.at) < age {
		return s, 0
	}
	ls, err := d.cl.ReadDir(parent.remote)
	if err != nil {
		delete(d.dirs, parent.remote)
		if errors.Is(err, os.ErrNotExist) {
			return nil, -fuse.ENOENT
		}
		if errors.Is(err, os.ErrPermission) {
			return nil, -fuse.EACCES
		}
		return nil, -fuse.EIO
	}
	sort.Slice(ls, func(i, j int) bool { return ls[i].Name() < ls[j].Name() })
	s := &dirSnapshot{lookup: map[string]int{}}
	for _, st := range ls {
		name := st.Name()
		if !di.ViewerPathAllowed(path.Join(parent.remote, name)) || !fs.ValidPath(name) || strings.ContainsAny(name, `/\:`) || strings.HasPrefix(name, ".") || (!st.IsDir() && !st.Mode().IsRegular()) {
			continue
		}
		local := displayFileName(name, s.lookup)
		s.lookup[strings.ToUpper(local)] = len(s.nodes)
		s.nodes = append(s.nodes, driveNode{path.Join(parent.local, local), path.Join(parent.remote, name), driveAttr(st.IsDir(), st.Size(), st.ModTime())})
	}
	s.at = time.Now()
	if len(d.dirs) > 64 {
		for k, old := range d.dirs {
			if time.Since(old.at) > age || len(d.dirs) > 64 {
				delete(d.dirs, k)
			}
		}
	}
	d.dirs[parent.remote] = s
	return s, 0
}
func (d *deviceDrive) lookup(p string) (driveNode, int) {
	if p == "/" || p == "" {
		return d.root, 0
	}
	p = strings.TrimPrefix(p, "/")
	if !fs.ValidPath(p) || strings.ContainsAny(p, ":\\\x00") {
		return driveNode{}, -fuse.ENOENT
	}
	n := d.root
	for _, part := range strings.Split(p, "/") {
		if !n.dir() {
			return driveNode{}, -fuse.ENOTDIR
		}
		if strings.HasPrefix(part, ".") || strings.EqualFold(part, "desktop.ini") || strings.EqualFold(part, "autorun.inf") {
			return driveNode{}, -fuse.ENOENT
		}
		s, rc := d.list(n, false)
		if rc != 0 {
			return driveNode{}, rc
		}
		i, ok := s.lookup[strings.ToUpper(part)]
		if !ok {
			return driveNode{}, -fuse.ENOENT
		}
		n = s.nodes[i]
	}
	return n, 0
}
func (d *deviceDrive) handle(fh uint64) (openedFile, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	f, ok := d.files[fh]
	return f, ok
}
func (d *deviceDrive) Getattr(p string, attr *fuse.Stat_t, fh uint64) int {
	if f, ok := d.handle(fh); ok {
		*attr = f.node.attr
		return 0
	}
	node, rc := d.lookup(p)
	if rc == 0 {
		*attr = node.attr
	}
	return rc
}
func (d *deviceDrive) Getpath(p string, fh uint64) (int, string) {
	if f, ok := d.handle(fh); ok {
		return 0, f.node.local
	}
	node, rc := d.lookup(p)
	return rc, node.local
}
func (d *deviceDrive) Opendir(p string) (int, uint64) {
	node, rc := d.lookup(p)
	if rc == 0 && !node.dir() {
		rc = -fuse.ENOTDIR
	}
	return rc, 0
}
func (d *deviceDrive) Releasedir(string, uint64) int { return 0 }
func (d *deviceDrive) Readdir(p string, fill func(string, *fuse.Stat_t, int64) bool, off int64, fh uint64) int {
	node, rc := d.lookup(p)
	if rc != 0 {
		return rc
	}
	if !node.dir() {
		return -fuse.ENOTDIR
	}
	s, rc := d.list(node, true)
	if rc != 0 {
		return rc
	}
	if p != "/" {
		if !fill(".", &node.attr, 0) || !fill("..", nil, 0) {
			return 0
		}
	}
	for _, n := range s.nodes {
		if !fill(path.Base(n.local), &n.attr, 0) {
			break
		}
	}
	return 0
}
func (d *deviceDrive) Open(p string, flags int) (int, uint64) {
	if flags&(fuse.O_ACCMODE|fuse.O_TRUNC|fuse.O_CREAT) != fuse.O_RDONLY {
		return -fuse.EROFS, 0
	}
	n, rc := d.lookup(p)
	if rc != 0 {
		return rc, 0
	}
	if n.dir() {
		return -fuse.EISDIR, 0
	}
	f, e := d.cl.Open(n.remote)
	if e != nil {
		if errors.Is(e, os.ErrNotExist) {
			return -fuse.ENOENT, 0
		}
		return -fuse.EACCES, 0
	}
	st, err := f.Stat()
	if err != nil || st.Size() != n.attr.Size || !st.Mode().IsRegular() || st.ModTime().Unix() > 1 && st.ModTime().Unix() != n.attr.Mtim.Sec {
		_ = f.Close()
		d.dirMu.Lock()
		delete(d.dirs, path.Dir(n.remote))
		d.dirMu.Unlock()
		return -fuse.EIO, 0
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.next++
	d.files[d.next] = openedFile{n, f}
	return 0, d.next
}
func (d *deviceDrive) Read(_ string, b []byte, offset int64, fh uint64) int {
	f, ok := d.handle(fh)
	if !ok {
		return -fuse.EBADF
	}
	if offset < 0 {
		return -fuse.EINVAL
	}
	if offset >= f.node.attr.Size {
		return 0
	}
	if int64(len(b)) > f.node.attr.Size-offset {
		b = b[:f.node.attr.Size-offset]
	}
	n, e := f.f.ReadAt(b, offset)
	if e != nil && (!errors.Is(e, io.EOF) || n != len(b)) {
		return -fuse.EIO
	}
	return n
}
func (d *deviceDrive) Release(_ string, fh uint64) int {
	d.mu.Lock()
	f, ok := d.files[fh]
	delete(d.files, fh)
	d.mu.Unlock()
	if ok {
		_ = f.f.Close()
	}
	return 0
}
func (d *deviceDrive) Flush(string, uint64) int                 { return 0 }
func (d *deviceDrive) Write(string, []byte, int64, uint64) int  { return -fuse.EROFS }
func (d *deviceDrive) Unlink(string) int                        { return -fuse.EROFS }
func (d *deviceDrive) Rmdir(string) int                         { return -fuse.EROFS }
func (d *deviceDrive) Rename(string, string) int                { return -fuse.EROFS }
func (d *deviceDrive) Mkdir(string, uint32) int                 { return -fuse.EROFS }
func (d *deviceDrive) Create(string, int, uint32) (int, uint64) { return -fuse.EROFS, 0 }
func (d *deviceDrive) Truncate(string, int64, uint64) int       { return -fuse.EROFS }
