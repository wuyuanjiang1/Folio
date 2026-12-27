package link

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const trash = ".cloudreve-trash"

var (
	validID    = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")
	ErrChanged = errors.New("文件或设备已变化")
	ErrDenied  = errors.New("设备只读或未上线")
	ErrPath    = errors.New("路径无效，或包含受保护的位置")
	ErrExists  = errors.New("目标已存在，请更换名称或目录")
)

type storage struct {
	*os.Root
	deny func(string, os.FileInfo) bool
}

func (r *storage) Open(p string) (*os.File, error) {
	st, err := inspect(r, filepath.ToSlash(p))
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, ErrDenied
	}
	f, err := r.Root.Open(p)
	if err != nil {
		return nil, err
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(st, opened) || unsafeOpenFile(f) {
		f.Close()
		return nil, ErrDenied
	}
	return f, nil
}
func (r *storage) Mkdir(p string, mode os.FileMode) error {
	if !permittedInternal(p) || protectedContainer(p) {
		return ErrDenied
	}
	return r.Root.Mkdir(p, mode)
}
func (r *storage) Remove(p string) error {
	if !permittedInternal(p) || protectedContainer(p) {
		return ErrDenied
	}
	return r.Root.Remove(p)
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
	if strings.Contains(s, "~") {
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
func folder(r *storage, p string) (*os.File, error) {
	st, err := inspect(r, p)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, ErrPath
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
	return f, nil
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
	err = noReplace(a, path.Base(from), b, path.Base(to))
	if err != nil && absent(r, to) == ErrExists {
		return ErrExists
	}
	return err
}
