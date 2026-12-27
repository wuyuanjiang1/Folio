package deviceindex

import (
	"bytes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Only opaque, server-generated IDs are used as spool filenames. Even a
// directory upload stays in a single private encrypted file. It never becomes
// a catalog device, never shares a local path, and never needs a cleartext copy.
const (
	deliveryChunk     = 768 << 10
	deliveryMaxFiles  = 2500
	deliveryMaxPieces = 128 << 10
	deliveryMaxBytes  = 64 << 30
	deliveryMaxNote   = 6 << 20
	deliveryLifetime  = 7 * 24 * time.Hour
	deliveryIdle      = 24 * time.Hour
)

var (
	ErrDeliveryInvalid = errors.New("发送清单或分块无效，请重新选择文件")
	ErrDeliverySpace   = errors.New("中心暂存空间或任务名额不足，请清理后再试")
	ErrDeliveryClosed  = errors.New("原投递已失效，请重新发送")
	ErrDeliveryStorage = errors.New("中心暂存区不可用，请检查磁盘后重试")
)

type DeliveryFile struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
	Dir  bool   `json:"dir"`
}

type deliveryLayout struct {
	root   Entry
	dirs   []string
	jobs   []copyFileJob
	starts map[string]int64
	total  int64
}

func layoutDelivery(files []DeliveryFile, stamp time.Time) (*deliveryLayout, error) {
	if len(files) == 0 || len(files) > deliveryMaxFiles {
		return nil, ErrDeliveryInvalid
	}
	l := &deliveryLayout{starts: map[string]int64{}}
	root, _, _ := strings.Cut(files[0].Path, "/")
	l.root = Entry{Path: root, Modified: stamp, Dir: len(files) > 1 || files[0].Dir || files[0].Path != root}
	// Explicit and implicit parents use one case-folded namespace. Reject
	// file/dir collisions before the first byte leaves the sender.
	names := map[string]string{}
	dirs := map[string]bool{}
	explicit := map[string]bool{}
	for _, f := range files {
		if !valid(f.Path) || protectedContainer(f.Path) || len(f.Path) > 1024 || strings.Count(f.Path, "/") >= 32 ||
			f.Size < 0 || f.Size > deliveryMaxBytes-l.total || f.Dir && f.Size != 0 || explicit[f.Path] ||
			(f.Path != root && !strings.HasPrefix(f.Path, root+"/")) {
			return nil, ErrDeliveryInvalid
		}
		explicit[f.Path] = true
		for p := f.Path; p != "."; p = path.Dir(p) {
			if len(path.Base(p)) > 255 || strings.ContainsAny(path.Base(p), "<>\"|?*") {
				return nil, ErrDeliveryInvalid
			}
			isDir := p != f.Path || f.Dir
			k := strings.ToLower(p)
			if prev, ok := names[k]; ok && (prev != p || !isDir || !dirs[p]) {
				return nil, ErrDeliveryInvalid
			}
			names[k] = p
			if isDir {
				dirs[p] = true
			}
		}
		if len(names) > deliveryMaxFiles {
			return nil, ErrDeliveryInvalid
		}
		if f.Dir {
			continue
		}
		l.starts[f.Path] = l.total
		l.total += f.Size
		rel := strings.TrimPrefix(strings.TrimPrefix(f.Path, root), "/")
		l.jobs = append(l.jobs, copyFileJob{rel: rel, entry: Entry{Path: f.Path, Size: f.Size, Modified: stamp}})
	}
	if l.root.Dir && !dirs[root] {
		return nil, ErrDeliveryInvalid
	}
	if !l.root.Dir {
		l.root.Size = l.total
	}
	for dir := range dirs {
		l.dirs = append(l.dirs, strings.TrimPrefix(strings.TrimPrefix(dir, root), "/"))
	}
	sort.Strings(l.dirs)
	return l, nil
}

type deliveryDisk struct {
	dir  string
	root *os.Root
	box  cipher.AEAD
}

func openDeliveryDisk(h *Hub) (*deliveryDisk, error) {
	if h == nil || h.box == nil || h.dir == "" {
		return nil, ErrDeliveryStorage
	}
	dir := filepath.Join(h.dir, ".folio-outbox")
	if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
		return nil, err
	}
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return nil, ErrDeliveryStorage
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(st, opened) {
		root.Close()
		return nil, ErrDeliveryStorage
	}
	return &deliveryDisk{dir: dir, root: root, box: h.box}, nil
}

func parcelKey(id string) bool {
	if len(id) != 32 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil && strings.ToLower(id) == id
}
func (d *deliveryDisk) open(name string, flags int) (*os.File, error) {
	st, err := d.root.Lstat(name)
	if err != nil || !st.Mode().IsRegular() || unsafeEntry(st) {
		return nil, ErrDeliveryStorage
	}
	f, err := d.root.OpenFile(name, flags, 0600)
	if err != nil {
		return nil, err
	}
	cur, err := f.Stat()
	if err != nil || !os.SameFile(st, cur) || unsafeOpenFile(f) {
		f.Close()
		return nil, ErrDeliveryStorage
	}
	return f, nil
}

func deliveryAD(id string, off int64) []byte {
	return []byte(fmt.Sprintf("folio/delivery/v1/%s/%d", id, off))
}
func (d *deliveryDisk) save(r deliveryRecord) error {
	plain, err := json.Marshal(r)
	if err != nil || !parcelKey(r.ID) || len(plain) > deliveryMaxNote-d.box.Overhead() {
		return ErrDeliveryStorage
	}
	data := d.box.Seal(nil, nil, plain, deliveryAD(r.ID, -1))
	tmp := key() + ".tmp"
	f, err := d.root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer d.root.Remove(tmp)
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = d.root.Rename(tmp, r.ID+".job"); err != nil {
		return err
	}
	// Best-effort directory fsync, unsupported on some platforms.
	if dir, e := d.root.Open("."); e == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}
func (d *deliveryDisk) load(id string) (deliveryRecord, error) {
	var r deliveryRecord
	if !parcelKey(id) {
		return r, ErrDeliveryInvalid
	}
	f, err := d.open(id+".job", os.O_RDONLY)
	if err != nil {
		return r, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, deliveryMaxNote+1))
	if err != nil || len(b) > deliveryMaxNote {
		return r, ErrDeliveryStorage
	}
	plain, err := d.box.Open(nil, nil, b, deliveryAD(id, -1))
	if err != nil || json.Unmarshal(plain, &r) != nil || r.ID != id || r.View.ID != id || !parcelKey(r.Nonce) || r.Owner == "" {
		return r, ErrDeliveryStorage
	}
	return r, nil
}

type deliveryPiece struct {
	offset, position int64
	length           int
}
type deliveryBlob struct {
	disk         *deliveryDisk
	id           string
	pieces       []deliveryPiece
	written, end int64
	layout       *deliveryLayout
}

// Each record has an untrusted length and one authenticated chunk, bound to
// this job and the byte offset. A crash can leave only a partial last record.
// It may be truncated on an unsealed upload. A sealed upload must be complete.
func (b *deliveryBlob) recover(sealed bool) error {
	f, err := b.disk.open(b.id+".bin", os.O_RDWR)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	var header [4]byte
	for b.end < st.Size() {
		if len(b.pieces) >= deliveryMaxPieces {
			return ErrDeliveryInvalid
		}
		if _, err := f.ReadAt(header[:], b.end); err != nil {
			if err == io.EOF {
				break
			}
			return err
		}
		size := int(binary.BigEndian.Uint32(header[:]))
		if size <= 0 || size > deliveryChunk || int64(size) > b.layout.total-b.written {
			return ErrDeliveryInvalid
		}
		next := b.end + 4 + int64(size+b.disk.box.Overhead())
		if next > st.Size() {
			break
		}
		b.pieces = append(b.pieces, deliveryPiece{b.written, b.end + 4, size})
		b.written += int64(size)
		b.end = next
	}
	if sealed && (b.written != b.layout.total || b.end != st.Size()) {
		return ErrDeliveryInvalid
	}
	if b.end < st.Size() {
		return f.Truncate(b.end)
	}
	return nil
}
func (b *deliveryBlob) readPiece(f *os.File, p deliveryPiece) ([]byte, error) {
	data := make([]byte, p.length+b.disk.box.Overhead())
	if _, err := f.ReadAt(data, p.position); err != nil {
		return nil, ErrConflict
	}
	v, err := b.disk.box.Open(data[:0], nil, data, deliveryAD(b.id, p.offset))
	if err != nil || len(v) != p.length {
		return nil, ErrConflict
	}
	return v, nil
}
func (b *deliveryBlob) pieceDigest(offset int64, length int) (string, error) {
	n := sort.Search(len(b.pieces), func(i int) bool { return b.pieces[i].offset >= offset })
	if n == len(b.pieces) || b.pieces[n].offset != offset || b.pieces[n].length != length {
		return "", ErrDeliveryInvalid
	}
	f, err := b.disk.open(b.id+".bin", os.O_RDONLY)
	if err != nil {
		return "", ErrDeliveryStorage
	}
	defer f.Close()
	data, err := b.readPiece(f, b.pieces[n])
	if err != nil {
		return "", err
	}
	return chunkDigest(data), nil
}

func (b *deliveryBlob) append(offset int64, body []byte) error {
	if len(body) == 0 || len(body) > deliveryChunk || offset < 0 || offset > b.written || int64(len(body)) > b.layout.total-offset {
		return ErrDeliveryInvalid
	}
	f, err := b.disk.open(b.id+".bin", os.O_RDWR)
	if err != nil {
		return ErrDeliveryStorage
	}
	defer f.Close()
	if offset != b.written {
		// A reply may be lost after fsync. Only acknowledge an exact replay.
		n := sort.Search(len(b.pieces), func(i int) bool { return b.pieces[i].offset >= offset })
		if n >= len(b.pieces) || b.pieces[n].offset != offset {
			return ErrDeliveryInvalid
		}
		p, err := b.readPiece(f, b.pieces[n])
		if err != nil || !bytes.Equal(p, body) {
			return ErrDeliveryInvalid
		}
		return nil
	}
	if len(b.pieces) >= deliveryMaxPieces {
		return ErrDeliverySpace
	}
	data := make([]byte, 4, 4+len(body)+b.disk.box.Overhead())
	binary.BigEndian.PutUint32(data, uint32(len(body)))
	data = b.disk.box.Seal(data, nil, body, deliveryAD(b.id, offset))
	if _, err = f.WriteAt(data, b.end); err == nil {
		err = f.Sync()
	}
	if err != nil {
		_ = f.Truncate(b.end)
		return ErrDeliveryStorage
	}
	b.pieces = append(b.pieces, deliveryPiece{offset, b.end + 4, len(body)})
	b.end += int64(len(data))
	b.written += int64(len(body))
	return nil
}

type deliveryFileInfo struct{ entry Entry }

func (fi deliveryFileInfo) Name() string       { return path.Base(fi.entry.Path) }
func (fi deliveryFileInfo) Size() int64        { return fi.entry.Size }
func (fi deliveryFileInfo) Mode() os.FileMode  { return 0600 }
func (fi deliveryFileInfo) ModTime() time.Time { return fi.entry.Modified }
func (fi deliveryFileInfo) IsDir() bool        { return false }
func (fi deliveryFileInfo) Sys() any           { return nil }

// fileReader over a bounded range of a sealed blob. Only a single decrypted
// chunk is held per reader. Close may run concurrently on pause or revocation.
type parcelFile struct {
	*io.SectionReader
	file *os.File
	info deliveryFileInfo
}

func (f *parcelFile) Stat() (os.FileInfo, error) { return f.info, nil }
func (f *parcelFile) Close() error               { return f.file.Close() }

type packetReader struct {
	blob   *deliveryBlob
	file   *os.File
	cached []byte
	start  int64
}

func (r *packetReader) ReadAt(buf []byte, off int64) (int, error) {
	n := 0
	for len(buf) > 0 {
		if off < 0 || off >= r.blob.written {
			return n, io.EOF
		}
		rel := off - r.start
		if rel < 0 || rel >= int64(len(r.cached)) {
			pieces := r.blob.pieces
			i := sort.Search(len(pieces), func(i int) bool { return pieces[i].offset > off }) - 1
			if i < 0 {
				return n, ErrConflict
			}
			data, err := r.blob.readPiece(r.file, pieces[i])
			if err != nil {
				return n, err
			}
			r.cached = data
			r.start = pieces[i].offset
			rel = off - r.start
		}
		m := copy(buf, r.cached[rel:])
		off += int64(m)
		n += m
		buf = buf[m:]
	}
	return n, nil
}
func (b *deliveryBlob) open(e Entry) (fileReader, error) {
	off, ok := b.layout.starts[e.Path]
	if !ok || e.Dir || off < 0 || off+e.Size > b.written {
		return nil, ErrConflict
	}
	f, err := b.disk.open(b.id+".bin", os.O_RDONLY)
	if err != nil {
		return nil, ErrConflict
	}
	read := &packetReader{blob: b, file: f}
	return &parcelFile{io.NewSectionReader(read, off, e.Size), f, deliveryFileInfo{e}}, nil
}

func chunkDigest(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }
