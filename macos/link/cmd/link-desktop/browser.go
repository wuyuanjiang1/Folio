// Download progress adapted from IsletDrive for Windows.
// Copyright (c) 2026 IsletDrive contributors. MIT, see ../../../LICENSE-IsletDrive.

package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	di "github.com/cloudreve/Cloudreve/v4/pkg/deviceindex"
	"github.com/pkg/sftp"
)

type fileEntry struct {
	Name           string
	Dir            bool
	Size, Modified int64
	Capacity, Free uint64
}
type jobView struct {
	ID, State, Message string
	Bytes, Total       int64
	Rows               []fileEntry
	Count              int
	Mime, Body         string
}
type fileJob struct {
	sync.Mutex
	jobView
	cancel                context.CancelFunc
	done                  chan struct{}
	saveName              string
	rate                  rateMeter
	canceling, committing bool
}
type fileTasks struct {
	byID map[string]*fileJob
	save *fileJob
}

func (t *fileTasks) close() {
	for _, j := range t.byID {
		j.cancel()
	}
	for _, j := range t.byID {
		select {
		case <-j.done:
		case <-time.After(1500 * time.Millisecond):
		}
	}
	t.byID = nil
	t.save = nil
}
func (j *fileJob) snapshot(offset int) jobView {
	j.Lock()
	defer j.Unlock()
	v := j.jobView
	v.Count = len(v.Rows)
	if offset < 0 || offset > v.Count {
		offset = 0
	}
	v.Rows = v.Rows[offset:min(v.Count, offset+300)]
	return v
}
func (t *fileTasks) action(r request, l di.Link, dir string) (any, error) {
	if r.Op == "downloadStatus" {
		if t.save == nil {
			return nil, nil
		}
		return t.save.progress(time.Now()), nil
	}
	if (r.Op == "fileSave" || r.Op == "filePreview") && r.Size < 0 {
		return nil, errors.New("无效的文件大小。")
	}
	if r.Op == "fileSave" && t.save != nil && t.save.busy() {
		return nil, errors.New("已有下载正在进行。")
	}
	if r.Op == "filePoll" || r.Op == "fileCancel" || r.Op == "fileDone" {
		j := t.byID[r.Job]
		if j == nil {
			return nil, errors.New("任务已结束，请刷新后重试。")
		}
		if r.Op != "filePoll" {
			if j == t.save {
				if r.Op == "fileCancel" {
					return j.askCancel(), nil
				}
				if j.busy() {
					return false, nil
				}
				t.save = nil
			}
			j.cancel()
			delete(t.byID, r.Job)
			return true, nil
		}
		return j.snapshot(r.Offset), nil
	}
	if l.ID == "" {
		return nil, errors.New("请先在「磁盘共享」中完成配对。")
	}
	p := strings.TrimPrefix(r.Path, "/")
	if p == "" && r.Op != "fileList" || p != "" && !validViewerPath(p) {
		return nil, errors.New("无效的设备路径。")
	}
	if t.byID == nil {
		t.byID = map[string]*fileJob{}
	}
	for id, j := range t.byID {
		select {
		case <-j.done:
			if j != t.save && len(t.byID) > 3 {
				delete(t.byID, id)
			}
		default:
		}
	}
	if len(t.byID) >= 6 {
		return nil, errors.New("正在处理其他文件，请稍后重试。")
	}
	var b [16]byte
	rand.Read(b[:])
	ctx, cancel := context.WithCancel(context.Background())
	j := &fileJob{jobView: jobView{ID: hex.EncodeToString(b[:]), State: "working"}, cancel: cancel, done: make(chan struct{})}
	if r.Op == "fileSave" {
		if t.save != nil {
			delete(t.byID, t.save.ID)
		}
		j.saveName = filepath.Base(r.Destination)
		j.Total = r.Size
		t.save = j
	}
	t.byID[j.ID] = j
	go func() {
		defer close(j.done)
		defer cancel()
		e := j.process(ctx, l, r, dir)
		// A sharing connection may reconnect while we are walking the directory.
		// Only retry reads, never repeat a save or silently retry a denied grant.
		if r.Op == "fileList" && errors.Is(e, errDirectory) && ctx.Err() == nil {
			select {
			case <-ctx.Done():
			case <-time.After(680 * time.Millisecond):
				e = j.process(ctx, l, r, dir)
			}
		}
		j.finish(e)
	}()
	return j.ID, nil
}

var errDirectory = errors.New("目录暂时不可用，请检查中心连接、授权状态和共享位置。")

func validViewerPath(p string) bool {
	return fs.ValidPath(p) && !strings.ContainsAny(p, "\\:\x00\r\n") &&
		!strings.HasPrefix(p, ".") && !strings.Contains(p, "/.")
}

// Quick Look uses its own private temporary folder. A user-selected download
// must use a real folder, never a link or a path through the app's settings.
func validDownloadTarget(dest, dir string) bool {
	if !filepath.IsAbs(dest) || filepath.Clean(dest) != dest || !filepath.IsLocal(filepath.Base(dest)) ||
		under(dir, dest) || strings.ContainsAny(dest, "\x00\r\n") {
		return false
	}
	for _, part := range strings.Split(filepath.ToSlash(dest), "/") {
		if strings.HasPrefix(part, ".") || strings.HasSuffix(strings.ToLower(part), ".app") {
			return false
		}
	}
	for _, blocked := range exclusions() {
		if under(blocked, dest) {
			return false
		}
	}
	parent := filepath.Dir(dest)
	resolved, err := filepath.EvalSymlinks(parent)
	return err == nil && resolved == parent
}

func (j *fileJob) process(ctx context.Context, l di.Link, r request, dir string) error {
	client, e := l.OpenExplorer(ctx)
	if errors.Is(e, di.ErrDenied) {
		return errors.New("请在中心网页选中这台 Mac，开启「客户端浏览」后刷新。")
	}
	if e != nil {
		if r.Op == "fileList" {
			return errDirectory
		}
		return errors.New("无法连接中心服务器，请检查网络和配对状态。")
	}
	defer client.Close()
	stop := context.AfterFunc(ctx, func() { client.Close() })
	defer stop()
	timeout := time.AfterFunc(30*time.Second, func() { client.Close() })
	defer timeout.Stop()
	p := "/" + strings.TrimPrefix(r.Path, "/")
	if r.Op == "fileList" {
		ls, e := client.ReadDirContext(ctx, p)
		if e != nil {
			return errDirectory
		}
		rows := make([]fileEntry, 0, len(ls))
		for _, st := range ls {
			if !validViewerPath(st.Name()) || strings.Contains(st.Name(), "/") {
				continue
			}
			row := fileEntry{Name: st.Name(), Dir: st.IsDir(), Size: st.Size(), Modified: st.ModTime().Unix()}
			if row.Dir && row.Modified == 1 && len(rows) < 64 {
				if sp, err := client.StatVFS(path.Join(p, st.Name())); err == nil && sp.Frsize != 0 && sp.Bavail <= sp.Blocks && sp.Blocks <= (^uint64(0))/sp.Frsize {
					row.Capacity = sp.Blocks * sp.Frsize
					row.Free = sp.Bavail * sp.Frsize
				}
			}
			rows = append(rows, row)
		}
		sort.SliceStable(rows, func(i, k int) bool {
			if rows[i].Dir != rows[k].Dir {
				return rows[i].Dir
			}
			return strings.ToLower(rows[i].Name) < strings.ToLower(rows[k].Name)
		})
		j.Lock()
		j.Rows = rows
		j.Unlock()
		return nil
	}
	if r.Op != "filePreview" && r.Op != "fileSave" {
		return errors.New("不支持的文件操作。")
	}
	f, e := client.Open(p)
	if e != nil {
		return errors.New("无法打开文件，请刷新目录或检查权限。")
	}
	defer f.Close()
	match := func(f *sftp.File) bool {
		st, err := f.Stat()
		return err == nil && st.Mode().IsRegular() && st.Size() == r.Size && st.ModTime().Unix() == r.Modified
	}
	if !match(f) {
		return errors.New("文件已变化，请刷新目录。")
	}
	j.Lock()
	j.Total = r.Size
	j.Unlock()
	preview := r.Op == "filePreview"
	if preview {
		mime := map[string]string{".png": "image/png", ".gif": "image/gif", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".txt": "text/plain", ".md": "text/plain", ".log": "text/plain", ".csv": "text/plain", ".json": "text/plain", ".yaml": "text/plain", ".yml": "text/plain", ".ini": "text/plain", ".py": "text/plain", ".go": "text/plain", ".js": "text/plain", ".ts": "text/plain", ".html": "text/plain", ".css": "text/plain"}[strings.ToLower(path.Ext(p))]
		if mime != "" && r.Size <= 16<<20 && (mime != "text/plain" || r.Size <= 1<<20) {
			data, err := io.ReadAll(io.LimitReader(f, r.Size+1))
			if err != nil || int64(len(data)) != r.Size || !match(f) {
				return errors.New("预览失败，请重新打开。")
			}
			body := string(data)
			if mime != "text/plain" {
				body = base64.StdEncoding.EncodeToString(data)
			}
			j.Lock()
			j.Body = body
			j.Mime = mime
			j.Bytes = r.Size
			j.Unlock()
			return nil
		}
		if runtime.GOOS != "darwin" || r.Size > 256<<20 {
			return errors.New("此文件请另存到本机后打开。")
		}
		if e = os.MkdirAll(dir, 0700); e != nil {
			return errors.New("无法创建预览目录。")
		}
		tmp, e := os.MkdirTemp(dir, ".preview-")
		if e != nil {
			return errors.New("无法准备快速查看。")
		}
		r.Destination = filepath.Join(tmp, path.Base(p))
		defer func() { _ = os.Remove(tmp) }()
	} else if !validDownloadTarget(r.Destination, dir) {
		return errors.New("请选择有效的保存位置。")
	}
	if _, err := os.Lstat(r.Destination); !os.IsNotExist(err) {
		return errors.New("同名文件已存在，请另选名称。")
	}
	temp, e := os.CreateTemp(filepath.Dir(r.Destination), ".cloudreve-download-*")
	if e != nil {
		return errors.New("无法在所选位置创建文件。")
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	buffer := make([]byte, 512*1024)
	var received int64
	j.Lock()
	j.rate.record(time.Now(), 0)
	j.Unlock()
	for received < r.Size {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		n, err := f.ReadAt(buffer[:min(int64(len(buffer)), r.Size-received)], received)
		if err != nil || n == 0 {
			return errors.New("下载中断，请重新下载。")
		}
		if _, e = temp.Write(buffer[:n]); e != nil {
			return errors.New("写入失败，请检查可用空间。")
		}
		received += int64(n)
		timeout.Reset(30 * time.Second)
		j.Lock()
		j.Bytes = received
		j.rate.record(time.Now(), received)
		j.Unlock()
	}
	if !match(f) || ctx.Err() != nil {
		return errors.New("文件已变化或传输已取消。")
	}
	if temp.Sync() != nil || temp.Close() != nil {
		return errors.New("写入失败，请检查可用空间。")
	}
	if !j.beginCommit() || ctx.Err() != nil {
		return context.Canceled
	}
	if di.PublishDownload(temp.Name(), r.Destination) != nil {
		return errors.New("无法完成保存，请检查文件名和目录权限。")
	}
	if preview {
		if ctx.Err() != nil {
			os.Remove(r.Destination)
			return ctx.Err()
		}
		cmd := exec.Command("/usr/bin/qlmanage", "-p", r.Destination)
		if err := cmd.Start(); err != nil {
			os.Remove(r.Destination)
			return errors.New("无法启动快速查看。")
		}
		go func() { _ = cmd.Wait(); _ = os.Remove(r.Destination); _ = os.Remove(filepath.Dir(r.Destination)) }()
	}
	return nil
}
