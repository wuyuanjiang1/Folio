package deviceindex

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

var (
	ErrDenied   = errors.New("设备只读或未上线")
	ErrBusy     = errors.New("设备正在处理另一项写入，请稍后重试")
	ErrPath     = errors.New("路径无效，或包含隐藏项、符号链接或不支持的名称")
	ErrExists   = errors.New("目标已存在，请更换名称或目录")
	ErrConflict = errors.New("原件已经变化，未覆盖文件。请保留草稿并重新打开")
	ErrText     = errors.New("仅允许编辑 1 MiB 以内的 UTF-8 文本")
	ErrPartial  = errors.New("目标已经写入，但源或目标状态发生变化。请检查两端目录和来源设备回收站")
	ErrRefresh  = errors.New("操作已提交，目录刷新失败。请先重新扫描，避免重复提交")
)

const maxText = 1 << 20

type Action struct {
	Op, Path, Name, To, Target, Version, Text, Record string
	Modified                                          time.Time
	Size                                              int64
	Dir                                               bool
}
type Recycled struct {
	ID      string    `json:"id"`
	Path    string    `json:"path"`
	Reason  string    `json:"reason"`
	Removed time.Time `json:"removed"`
}

func inside(root, p string) bool {
	rel, err := filepath.Rel(root, p)
	return err == nil && filepath.IsLocal(rel)
}
func key() string { var b [16]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }
func safe(s string) bool {
	if blockedName(s) {
		return false
	}
	if s == "" || !utf8.ValidString(s) || strings.HasPrefix(s, ".") || strings.HasSuffix(s, ".") || strings.TrimSpace(s) != s || strings.ContainsAny(s, "/\\:\x00\r\n") || strings.EqualFold(s, "$RECYCLE.BIN") || strings.EqualFold(s, "System Volume Information") {
		return false
	}
	if runtime.GOOS == "windows" && strings.Contains(s, "~") {
		return false
	}
	_, err := filepath.Localize(s)
	return err == nil
}
func valid(p string) bool {
	if p == "" || !fs.ValidPath(p) || blockedLocation(p) {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if !safe(part) {
			return false
		}
	}
	return true
}

// Internal paths may include our private staging directories. Only call
// after validating all client-supplied components.
func inspect(r *storage, p string) (os.FileInfo, error) {
	if !permittedInternal(p) {
		return nil, ErrDenied
	}
	var st os.FileInfo
	var err error
	cur := "."
	for _, part := range strings.Split(p, "/") {
		cur = path.Join(cur, part)
		st, err = r.Lstat(cur)
		if err != nil {
			return nil, err
		}
		if cur != "." && unsafeEntry(st) || r.deny != nil && r.deny(cur, st) {
			return nil, ErrPath
		}
	}
	return st, nil
}
func folder(r *storage, p string) (*directory, error) {
	st, err := inspect(r, p)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, ErrPath
	}
	if r.client != nil {
		return &directory{r: r, p: p}, nil
	}
	f, err := r.Root.Open(p)
	if err != nil {
		return nil, err
	}
	got, err := f.Stat()
	if err != nil || !os.SameFile(st, got) {
		f.Close()
		return nil, ErrChanged
	}
	return &directory{File: f}, nil
}
func absent(r *storage, p string) error {
	_, err := r.Lstat(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err == nil {
		return ErrExists
	}
	return err
}
func publish(r *storage, from, to string) error {
	return publishChecked(r, from, to, false, nil)
}

// Run the commit fence after the potentially slow directory walk and all
// network preparation, immediately before issuing the final namespace change.
func publishChecked(r *storage, from, to string, link bool, before func() error) error {
	if r.capture != nil {
		r.capture.begin(to)
	}
	if err := guardRelocation(r, from, to); err != nil {
		return err
	}
	if err := absent(r, to); err != nil {
		return err
	}
	a, err := folder(r, path.Dir(from))
	if err != nil {
		return err
	}
	defer a.Close()
	b, err := folder(r, path.Dir(to))
	if err != nil {
		return err
	}
	defer b.Close()
	if before != nil {
		if err = before(); err != nil {
			return err
		}
	}
	if link && r.session != nil {
		// Link is an exclusive create. After success the receiver owns its
		// copy, even if the stage cleanup worker must finish the unlink.
		err = r.client.Link(r.at(from), r.at(to))
		if err == nil {
			_ = r.client.Remove(r.at(from))
		}
	} else if r.client != nil {
		err = r.client.Rename(r.at(from), r.at(to))
	} else {
		err = noReplace(a.File, path.Base(from), b.File, path.Base(to))
	}
	if err != nil && absent(r, to) == ErrExists {
		return ErrExists
	}
	if err == nil && r.capture != nil {
		r.capture.published = true
	}
	return err
}
func (d *Device) checkLive(r *storage) error {
	if r.client != nil {
		_, err := r.Lstat(".")
		return err
	}
	if check(r.Root, d.ID) != nil {
		return ErrChanged
	}
	live, err := d.root()
	if err != nil {
		return ErrChanged
	}
	defer live.Close()
	a, err := r.Stat(".")
	if err != nil {
		return err
	}
	b, err := live.Stat(".")
	if err != nil || !os.SameFile(a, b) {
		return ErrChanged
	}
	return nil
}
func (d *Device) current(r *storage, a Action) (os.FileInfo, error) {
	if !valid(a.Path) {
		return nil, ErrPath
	}
	d.mu.RLock()
	i, ok := d.data.paths[a.Path]
	var e Entry
	if ok {
		e = d.data.Entries[i]
	}
	d.mu.RUnlock()
	if !ok || e.Dir != a.Dir || !e.Modified.Equal(a.Modified) || e.Size != a.Size {
		return nil, ErrConflict
	}
	st, err := inspect(r, a.Path)
	if err != nil {
		return nil, err
	}
	if st.IsDir() != a.Dir || !st.ModTime().Equal(a.Modified) || st.Size() != a.Size {
		return nil, ErrConflict
	}
	return st, nil
}
func (d *Device) begin() (*storage, error) {
	if !d.Info().Online {
		return nil, ErrDenied
	}
	if !d.writer.TryLock() {
		return nil, ErrBusy
	}
	r, err := d.root()
	if err != nil {
		d.writer.Unlock()
		return nil, ErrChanged
	}
	d.captureRelocation(r)
	return r, nil
}
func (d *Device) end(r *storage) { r.Close(); d.writer.Unlock() }

// A mutation only invalidates its source and/or destination parents.
func (d *Device) rescan(r *storage, parents ...string) error {
	d.scanLock.Lock()
	defer d.scanLock.Unlock()
	v := d.indexView()
	seen := map[string]bool{}
	for _, dir := range parents {
		if seen[dir] {
			continue
		}
		seen[dir] = true
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		part, err := d.readFolder(ctx, dir, v.scope)
		cancel()
		if err != nil {
			return ErrRefresh
		}
		if r.capture != nil {
			r.capture.include(v, dir, part)
		}
		if !d.publishRemote(v.epoch, part, false, false) {
			return ErrRefresh
		}
	}
	return nil
}

func temp(p string) string { return path.Join(path.Dir(p), ".cloudreve-part-"+key()) }
func writeNew(r *storage, p string, src io.Reader, n int64, mode os.FileMode) error {
	f, err := r.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	count, err := io.Copy(f, src)
	if err == nil && count != n {
		err = io.ErrUnexpectedEOF
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		_ = r.Remove(p)
	}
	return err
}

type cancellable struct {
	ctx context.Context
	r   io.Reader
}

func (c cancellable) Read(b []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(b)
}
func (d *Device) Upload(ctx context.Context, parent, name string, n int64, body io.Reader) error {
	if !d.Writable || d.readOnlyRoot() {
		return ErrDenied
	}
	if (parent != "" && !valid(parent)) || !safe(name) || !valid(path.Join(parent, name)) || protectedContainer(path.Join(parent, name)) || n < 0 || n > 1<<50 {
		return ErrPath
	}
	r, err := d.begin()
	if err != nil {
		return err
	}
	defer d.end(r)
	dst := path.Join(parent, name)
	f, err := folder(r, path.Dir(dst))
	if err != nil {
		return err
	}
	f.Close()
	if err = absent(r, dst); err != nil {
		return err
	}
	tmp := temp(dst)
	err = writeNew(r, tmp, cancellable{ctx, io.LimitReader(body, n+1)}, n, 0600)
	if err != nil {
		return err
	}
	defer r.Remove(tmp)
	if err = ctx.Err(); err != nil {
		return err
	}
	if err = d.checkLive(r); err != nil {
		return err
	}
	if err = publish(r, tmp, dst); err != nil {
		return err
	}
	return d.rescan(r, parent)
}
func textData(r *storage, p string) ([]byte, string, error) {
	if !valid(p) {
		return nil, "", ErrPath
	}
	switch strings.ToLower(path.Ext(p)) {
	case ".txt", ".md", ".json", ".csv", ".log", ".ini", ".yaml", ".yml", ".go", ".py", ".js", ".ts", ".html", ".css":
	default:
		return nil, "", ErrText
	}
	st, err := inspect(r, p)
	if err != nil {
		return nil, "", err
	}
	if !st.Mode().IsRegular() || st.Size() > maxText {
		return nil, "", ErrText
	}
	f, err := r.Open(p)
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxText+1))
	if err != nil {
		return nil, "", err
	}
	if len(b) > maxText || !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
		return nil, "", ErrText
	}
	sum := sha256.Sum256(b)
	return b, hex.EncodeToString(sum[:]), nil
}
func (d *Device) Text(p string) (string, string, error) {
	if _, ok := d.Lookup(p); !ok {
		return "", "", ErrChanged
	}
	r, err := d.root()
	if err != nil {
		return "", "", err
	}
	defer r.Close()
	b, v, err := textData(r, p)
	return string(b), v, err
}

const trash = ".cloudreve-trash"

func getRecord(r *storage, id string) (Recycled, error) {
	var item Recycled
	if len(id) != 32 || !validID.MatchString(id) {
		return item, ErrPath
	}
	p := path.Join(trash, id, "info.json")
	st, err := inspect(r, p)
	if err != nil || !st.Mode().IsRegular() || st.Size() > 65536 {
		return item, ErrPath
	}
	b, err := r.ReadFile(p)
	if err != nil {
		return item, err
	}
	if json.Unmarshal(b, &item) != nil || id != item.ID || !valid(item.Path) {
		return item, ErrPath
	}
	_, err = inspect(r, path.Join(trash, id, "data"))
	return item, err
}
func (d *Device) Trash() ([]Recycled, error) {
	items := []Recycled{}
	if !d.Writable || d.readOnlyRoot() {
		return nil, ErrDenied
	}
	r, err := d.root()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	f, err := folder(r, trash)
	if errors.Is(err, os.ErrNotExist) {
		return items, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	entries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	for _, v := range entries {
		if v.IsDir() {
			if rec, e := getRecord(r, v.Name()); e == nil {
				items = append(items, rec)
			}
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Removed.After(items[j].Removed) })
	return items, nil
}
func recycle(r *storage, p, reason string) (string, error) {
	if !valid(p) || protectedContainer(p) {
		return "", ErrDenied
	}
	if err := r.Mkdir(trash, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	f, err := folder(r, trash)
	if err != nil {
		return "", err
	}
	f.Close()
	id := key()
	dir := path.Join(trash, id)
	if err = r.Mkdir(dir, 0700); err != nil {
		return "", err
	}
	meta := path.Join(dir, "info.json")
	b, err := json.Marshal(Recycled{id, p, reason, time.Now().UTC()})
	if err != nil {
		return "", err
	}
	if err = writeNew(r, meta, bytes.NewReader(b), int64(len(b)), 0600); err != nil {
		r.Remove(dir)
		return "", err
	}
	if err = publish(r, p, path.Join(dir, "data")); err != nil {
		r.Remove(meta)
		r.Remove(dir)
		return "", err
	}
	return id, nil
}
func restore(r *storage, id string) (string, error) {
	rec, err := getRecord(r, id)
	if err != nil {
		return "", err
	}
	dir := path.Join(trash, id)
	if err = publish(r, path.Join(dir, "data"), rec.Path); err != nil {
		return "", err
	}
	r.Remove(path.Join(dir, "info.json"))
	r.Remove(dir)
	return rec.Path, nil
}
func edit(r *storage, a Action, st os.FileInfo) error {
	old, v, err := textData(r, a.Path)
	if err != nil {
		return err
	}
	if v != a.Version {
		return ErrConflict
	}
	txt := a.Text
	if bytes.Contains(old, []byte("\r\n")) && !bytes.Contains(bytes.ReplaceAll(old, []byte("\r\n"), nil), []byte("\n")) {
		txt = strings.ReplaceAll(strings.ReplaceAll(txt, "\r\n", "\n"), "\n", "\r\n")
	}
	if len(txt) > maxText || strings.IndexByte(txt, 0) >= 0 || !utf8.ValidString(txt) {
		return ErrText
	}
	if string(old) == txt {
		return nil
	}
	tmp := temp(a.Path)
	if err = writeNew(r, tmp, strings.NewReader(txt), int64(len(txt)), st.Mode().Perm()); err != nil {
		return err
	}
	defer r.Remove(tmp)
	id, err := recycle(r, a.Path, "edit")
	if err != nil {
		return err
	}
	// Compare again after isolating the old file; never overwrite a new writer.
	back, err := r.Open(path.Join(trash, id, "data"))
	if err == nil {
		h := sha256.New()
		_, err = io.Copy(h, io.LimitReader(back, maxText+1))
		back.Close()
		if hex.EncodeToString(h.Sum(nil)) != a.Version {
			err = ErrConflict
		}
	}
	if err == nil {
		err = publish(r, tmp, a.Path)
	}
	if err != nil {
		if _, restoreErr := restore(r, id); restoreErr != nil {
			return ErrPartial
		}
	}
	return err
}
func (c *Catalog) Apply(ctx context.Context, d *Device, a Action) error {
	if a.Op != "copy" && (!d.Writable || d.readOnlyRoot()) {
		return ErrDenied
	}
	r, err := d.begin()
	if err != nil {
		return err
	}
	defer d.end(r)
	if err = ctx.Err(); err != nil {
		return err
	}
	switch a.Op {
	case "mkdir":
		if a.Path != "" && !valid(a.Path) || !safe(a.Name) {
			return ErrPath
		}
		p := path.Join(a.Path, a.Name)
		if !valid(p) || protectedContainer(p) {
			return ErrDenied
		}
		f, e := folder(r, path.Dir(p))
		if e != nil {
			return e
		}
		f.Close()
		if err = absent(r, p); err == nil {
			err = r.Mkdir(p, 0700)
		}
	case "restore":
		a.Path, err = restore(r, a.Record)
	default:
		st, e := d.current(r, a)
		if e != nil {
			return e
		}
		switch a.Op {
		case "trash":
			_, err = recycle(r, a.Path, "trash")
		case "rename":
			if !safe(a.Name) {
				return ErrPath
			}
			err = publish(r, a.Path, path.Join(path.Dir(a.Path), a.Name))
		case "edit":
			err = edit(r, a, st)
		case "move", "copy":
			dest := c.Find(a.To)
			if dest == nil || !dest.Writable || dest.readOnlyRoot() {
				return ErrDenied
			}
			if !safe(a.Name) || a.Target != "" && !valid(a.Target) {
				return ErrPath
			}
			to := path.Join(a.Target, a.Name)
			if !valid(to) || protectedContainer(to) || protectedContainer(a.Path) {
				return ErrDenied
			}
			if dest == d && st.IsDir() && strings.HasPrefix(strings.ToLower(to)+"/", strings.ToLower(a.Path)+"/") {
				return ErrPath
			}
			if dest == d && a.Op == "move" {
				err = publish(r, a.Path, to)
				break
			}
			dr := r
			if dest != d {
				dr, e = dest.begin()
				if e != nil {
					return e
				}
				defer dest.end(dr)
			}
			err = transfer(ctx, d, r, dest, dr, a, to)
			if dest != d && (err == nil || err == ErrPartial) {
				if e = dest.rescan(dr, a.Target); err == nil && e != nil {
					if a.Op == "move" {
						_ = d.rescan(r, pathDirOf(a.Path))
					}
					return e
				}
			}
			if dest != d && a.Op == "copy" {
				return err
			}
		default:
			return ErrPath
		}
	}
	if err != nil {
		if err == ErrPartial {
			d.rescan(r, pathDirOf(a.Path))
		}
		return err
	}
	switch a.Op {
	case "mkdir":
		return d.rescan(r, a.Path)
	case "move", "copy":
		if a.To == d.ID {
			return d.rescan(r, pathDirOf(a.Path), a.Target)
		}
	}
	return d.rescan(r, pathDirOf(a.Path))
}
