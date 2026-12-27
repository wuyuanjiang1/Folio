package httpui

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	deviceindex "isletdrive.local/core/pkg/deviceindex"
)

const (
	filePageSize       = 100
	fileActionBodySize = int64(16 << 20)
)

var (
	errFileUploadShort = errors.New("upload body is shorter than declared")
	errFileUploadLong  = errors.New("upload body is longer than declared")
)

type fileEntryView struct {
	Path     string `json:"path"`
	Dir      bool   `json:"dir"`
	Size     int64  `json:"size"`
	Modified string `json:"modified"`
	Starred  bool   `json:"starred"`
}

type fileListResponse struct {
	Entries []fileEntryView  `json:"entries"`
	Total   int              `json:"total"`
	Info    deviceindex.Info `json:"info"`
}

type fileTrashView struct {
	ID      string `json:"id"`
	Path    string `json:"path"`
	Removed string `json:"removed"`
	Reason  string `json:"reason"`
}

type fileTextResponse struct {
	Text    string `json:"text"`
	Version string `json:"version"`
}

type fileActionRequest struct {
	// Callers may echo an entire listing entry. Only the library star
	// operation changes favorites. Never use this display flag for access.
	Starred  *bool      `json:"starred"`
	Op       *string    `json:"op"`
	Path     *string    `json:"path"`
	Name     *string    `json:"name"`
	To       *string    `json:"to"`
	Target   *string    `json:"target"`
	Version  *string    `json:"version"`
	Text     *string    `json:"text"`
	Record   *string    `json:"record"`
	Modified *time.Time `json:"modified"`
	Size     *int64     `json:"size"`
	Dir      *bool      `json:"dir"`
}

type fileScanKey struct {
	server *Server
	id     string
}

type fileScanCall struct {
	done chan struct{}
	err  error
}

var fileScans = struct {
	sync.Mutex
	calls map[fileScanKey]*fileScanCall
}{
	calls: make(map[fileScanKey]*fileScanCall),
}

type fileUploadBody struct {
	src     io.Reader
	want    int64
	left    int64
	read    int64
	failure error
}

func (b *fileUploadBody) Read(p []byte) (int, error) {
	if b.failure != nil {
		return 0, b.failure
	}
	if len(p) == 0 {
		return 0, nil
	}

	if b.left == 0 {
		var extra [1]byte
		for {
			n, err := b.src.Read(extra[:])
			if n > 0 {
				b.failure = errFileUploadLong
				return 0, b.failure
			}
			if err != nil {
				if err == io.EOF {
					return 0, io.EOF
				}
				b.failure = err
				return 0, err
			}
		}
	}

	if int64(len(p)) > b.left {
		p = p[:int(b.left)]
	}

	n, err := b.src.Read(p)
	b.left -= int64(n)
	b.read += int64(n)

	if b.left == 0 {
		if err == io.EOF {
			return n, nil
		}
		if err != nil {
			b.failure = err
		}
		return n, err
	}

	if err == io.EOF {
		b.failure = errFileUploadShort
		return n, b.failure
	}
	if err != nil {
		b.failure = err
	}
	return n, err
}

func (b *fileUploadBody) verify() error {
	if b.failure != nil {
		return b.failure
	}
	if b.read != b.want {
		return errFileUploadShort
	}

	var probe [1]byte
	for {
		_, err := b.Read(probe[:])
		switch {
		case err == io.EOF:
			return nil
		case err != nil:
			return err
		}
	}
}

func (s *Server) fileRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/devices", s.admin(func(w http.ResponseWriter, r *http.Request) {
		if s.Cat == nil {
			fail(w, http.StatusServiceUnavailable, "设备目录不可用")
			return
		}

		devices := s.Cat.All()
		infos := make([]deviceindex.Info, 0, len(devices))
		for _, d := range devices {
			if d != nil {
				infos = append(infos, s.Cat.DeviceInfo(d))
			}
		}
		ok(w, infos)
	}))

	m.HandleFunc("GET /api/devices/{id}/list", s.admin(func(w http.ResponseWriter, r *http.Request) {
		d := fileDevice(s, w, r.PathValue("id"))
		if d == nil {
			return
		}

		query := r.URL.Query()
		offset := 0
		if query.Has("offset") {
			var valid bool
			offset, valid = fileOffset(query.Get("offset"))
			if !valid {
				fail(w, http.StatusBadRequest, "分页参数无效")
				return
			}
		}

		parent := query.Get("path")
		search := query.Get("q")
		d.Browse(r.Context(), parent, search)
		entries, total := d.List(parent, search, offset, filePageSize)

		favorites, err := s.Store.Locations(fmt.Sprintf("account/%d", current(r).ID), true)
		if err != nil {
			fail(w, 500, "暂时无法读取收藏")
			return
		}
		stars := make(map[string]bool)
		for _, v := range favorites {
			if v.Device == d.ID {
				stars[v.Path] = true
			}
		}
		views := make([]fileEntryView, 0, len(entries))
		for _, entry := range entries {
			views = append(views, fileEntryView{
				Path:     entry.Path,
				Dir:      entry.Dir,
				Size:     entry.Size,
				Modified: entry.Modified.Format(time.RFC3339Nano),
				Starred:  stars[entry.Path],
			})
		}

		ok(w, fileListResponse{
			Entries: views,
			Total:   total,
			Info:    s.Cat.DeviceInfo(d),
		})
	}))

	m.HandleFunc("POST /api/devices/{id}/scan", s.admin(func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		d := fileDevice(s, w, id)
		if d == nil {
			return
		}

		if err := fileRefresh(r.Context(), s, id, d); err != nil {
			fileFail(w, err)
			return
		}
		ok(w, s.Cat.DeviceInfo(d))
	}))

	m.HandleFunc("GET /api/devices/{id}/text", s.admin(func(w http.ResponseWriter, r *http.Request) {
		d := fileDevice(s, w, r.PathValue("id"))
		if d == nil {
			return
		}

		query := r.URL.Query()
		if !query.Has("path") {
			fail(w, http.StatusBadRequest, "缺少文件路径")
			return
		}

		text, version, err := d.Text(query.Get("path"))
		if err != nil {
			fileFail(w, err)
			return
		}
		ok(w, fileTextResponse{Text: text, Version: version})
	}))

	m.HandleFunc("GET /api/devices/{id}/content", s.admin(func(w http.ResponseWriter, r *http.Request) {
		d := fileDevice(s, w, r.PathValue("id"))
		if d == nil {
			return
		}
		fileServeContent(w, r, d)
	}))

	m.HandleFunc("GET /api/devices/{id}/trash", s.admin(func(w http.ResponseWriter, r *http.Request) {
		d := fileDevice(s, w, r.PathValue("id"))
		if d == nil {
			return
		}

		records, err := d.Trash()
		if err != nil {
			fileFail(w, err)
			return
		}

		views := make([]fileTrashView, 0, len(records))
		for _, record := range records {
			views = append(views, fileTrashView{
				ID:      record.ID,
				Path:    record.Path,
				Removed: record.Removed.Format(time.RFC3339Nano),
				Reason:  record.Reason,
			})
		}
		ok(w, views)
	}))

	m.HandleFunc("POST /api/devices/{id}/upload", s.admin(func(w http.ResponseWriter, r *http.Request) {
		d := fileDevice(s, w, r.PathValue("id"))
		if d == nil {
			return
		}

		query := r.URL.Query()
		if !query.Has("path") || !query.Has("name") || !query.Has("bytes") {
			fail(w, http.StatusBadRequest, "上传参数不完整")
			return
		}

		name := query.Get("name")
		if name == "" {
			fail(w, http.StatusBadRequest, "文件名不能为空")
			return
		}

		size, err := strconv.ParseInt(query.Get("bytes"), 10, 64)
		if err != nil || size < 0 {
			fail(w, http.StatusBadRequest, "上传字节数无效")
			return
		}

		chunked := false
		for _, encoding := range r.TransferEncoding {
			if strings.EqualFold(encoding, "chunked") {
				chunked = true
				break
			}
		}
		if r.ContentLength >= 0 {
			if r.ContentLength != size {
				fail(w, http.StatusBadRequest, "上传长度与声明不符")
				return
			}
		} else if !chunked {
			fail(w, http.StatusLengthRequired, "上传必须提供内容长度")
			return
		}

		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/octet-stream" {
			fail(w, http.StatusUnsupportedMediaType, "上传内容类型无效")
			return
		}

		src := r.Body
		if src == nil {
			src = http.NoBody
		}
		body := &fileUploadBody{src: src, want: size, left: size}

		if err := d.Upload(r.Context(), query.Get("path"), name, size, body); err != nil {
			fileFail(w, err)
			return
		}
		if err := body.verify(); err != nil {
			fileFail(w, err)
			return
		}
		ok(w, s.Cat.DeviceInfo(d))
	}))

	m.HandleFunc("POST /api/devices/{id}/action", s.admin(func(w http.ResponseWriter, r *http.Request) {
		d := fileDevice(s, w, r.PathValue("id"))
		if d == nil {
			return
		}

		var request fileActionRequest
		if !decode(w, r, &request, fileActionBodySize) {
			return
		}

		action, message := request.action()
		if message != "" {
			fail(w, http.StatusBadRequest, message)
			return
		}

		if fileActionNeedsVersion(action.Op) && !action.Dir {
			entry, found := d.Lookup(action.Path)
			if !found {
				fail(w, http.StatusNotFound, "条目不存在")
				return
			}
			if !fileSameVersion(entry, action) {
				fail(w, http.StatusConflict, "条目已变化，请刷新")
				return
			}
		}

		if action.Op == "copy" || action.Op == "move" {
			if s.Cat.Find(action.To) == nil {
				fail(w, http.StatusNotFound, "目标设备不存在")
				return
			}
		}

		err := s.Cat.Apply(r.Context(), d, action)
		if err == nil || errors.Is(err, deviceindex.ErrRefresh) {
			var refsErr error
			switch action.Op {
			case "rename":
				refsErr = s.Store.RelocateLocations(d.ID, action.Path, d.ID, path.Join(path.Dir(action.Path), action.Name))
			case "move":
				refsErr = s.Store.RelocateLocations(d.ID, action.Path, action.To, path.Join(action.Target, action.Name))
			case "trash":
				refsErr = s.Store.RelocateLocations(d.ID, action.Path, "", "")
			}
			if refsErr != nil {
				fail(w, 500, "文件操作已完成，收藏与最近访问更新失败。请勿重复提交。")
				return
			}
		}
		if err != nil {
			fileFail(w, err)
			return
		}
		ok(w, s.Cat.DeviceInfo(d))
	}))
}

func fileDevice(s *Server, w http.ResponseWriter, id string) *deviceindex.Device {
	if s.Cat == nil {
		fail(w, http.StatusServiceUnavailable, "设备目录不可用")
		return nil
	}
	d := s.Cat.Find(id)
	if d == nil {
		fail(w, http.StatusNotFound, "设备不存在")
		return nil
	}
	return d
}

func fileOffset(raw string) (int, bool) {
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < 0 {
		return 0, false
	}
	if uint64(value) > uint64(^uint(0)>>1) {
		return 0, false
	}
	return int(value), true
}

func fileRefresh(ctx context.Context, s *Server, id string, d *deviceindex.Device) error {
	// A remote Refresh only lists the root. The explicit device scan
	// should include its nested shares, like the library's index button.
	// Use the same scheduler so repeated requests coalesce. The local
	// endpoint keeps its synchronous response for existing clients.
	if d.Info().Kind != "" {
		return s.Cat.RequestIndex(id)
	}
	key := fileScanKey{server: s, id: id}

	fileScans.Lock()
	if call, exists := fileScans.calls[key]; exists {
		fileScans.Unlock()
		select {
		case <-call.done:
			return call.err
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	call := &fileScanCall{done: make(chan struct{})}
	fileScans.calls[key] = call
	fileScans.Unlock()

	err := d.Refresh(ctx)

	fileScans.Lock()
	call.err = err
	delete(fileScans.calls, key)
	close(call.done)
	fileScans.Unlock()

	return err
}

func (r *fileActionRequest) action() (deviceindex.Action, string) {
	if r.Op == nil || *r.Op == "" {
		return deviceindex.Action{}, "缺少操作类型"
	}

	op := *r.Op
	switch op {
	case "mkdir":
		if r.Path == nil {
			return deviceindex.Action{}, "缺少父目录路径"
		}
		if r.Name == nil || *r.Name == "" {
			return deviceindex.Action{}, "缺少目录名称"
		}
		return deviceindex.Action{Op: op, Path: *r.Path, Name: *r.Name}, ""

	case "restore":
		if r.Record == nil || *r.Record == "" {
			return deviceindex.Action{}, "缺少回收站记录"
		}
		return deviceindex.Action{Op: op, Record: *r.Record}, ""

	case "trash", "rename", "edit", "copy", "move":
		if r.Path == nil || r.Size == nil || r.Dir == nil || r.Modified == nil {
			return deviceindex.Action{}, "缺少当前条目信息"
		}

		action := deviceindex.Action{
			Op:       op,
			Path:     *r.Path,
			Size:     *r.Size,
			Dir:      *r.Dir,
			Modified: *r.Modified,
		}

		switch op {
		case "rename":
			if r.Name == nil || *r.Name == "" {
				return deviceindex.Action{}, "缺少新名称"
			}
			action.Name = *r.Name

		case "edit":
			if r.Text == nil || r.Version == nil || *r.Version == "" {
				return deviceindex.Action{}, "缺少文本内容或版本"
			}
			action.Text = *r.Text
			action.Version = *r.Version

		case "copy", "move":
			if r.To == nil || *r.To == "" || r.Target == nil || r.Name == nil || *r.Name == "" {
				return deviceindex.Action{}, "缺少目标设备、目录或文件名"
			}
			action.To = *r.To
			action.Target = *r.Target
			action.Name = *r.Name
		}
		return action, ""

	default:
		return deviceindex.Action{}, "不支持的操作"
	}
}

func fileActionNeedsVersion(op string) bool {
	switch op {
	case "trash", "rename", "edit", "copy", "move":
		return true
	default:
		return false
	}
}

func fileSameVersion(entry deviceindex.Entry, action deviceindex.Action) bool {
	return entry.Path == action.Path &&
		entry.Size == action.Size &&
		entry.Dir == action.Dir &&
		entry.Modified.Equal(action.Modified)
}

func fileServeContent(w http.ResponseWriter, r *http.Request, d *deviceindex.Device) {
	query := r.URL.Query()
	if !query.Has("path") {
		fail(w, http.StatusBadRequest, "缺少文件路径")
		return
	}

	var expectedSize *int64
	if query.Has("size") {
		size, err := strconv.ParseInt(query.Get("size"), 10, 64)
		if err != nil || size < 0 {
			fail(w, http.StatusBadRequest, "文件大小参数无效")
			return
		}
		expectedSize = &size
	}

	var expectedModified *time.Time
	if query.Has("modified") {
		modified, err := time.Parse(time.RFC3339Nano, query.Get("modified"))
		if err != nil {
			fail(w, http.StatusBadRequest, "文件修改时间参数无效")
			return
		}
		expectedModified = &modified
	}

	entry, found := d.Lookup(query.Get("path"))
	if !found {
		fail(w, http.StatusNotFound, "文件不存在")
		return
	}
	if entry.Dir {
		fail(w, http.StatusBadRequest, "不能下载目录")
		return
	}
	if expectedSize != nil && entry.Size != *expectedSize {
		fail(w, http.StatusConflict, "文件已变化，请刷新")
		return
	}
	if expectedModified != nil && !entry.Modified.Equal(*expectedModified) {
		fail(w, http.StatusConflict, "文件已变化，请刷新")
		return
	}

	reader, err := d.Open(entry)
	if err != nil {
		fileFail(w, err)
		return
	}
	defer reader.Close()

	name := path.Base(entry.Path)
	if name == "" || name == "." || name == "/" {
		name = "download"
	}

	dispositionType := "attachment"
	contentType := "application/octet-stream"
	if query.Get("preview") == "1" {
		if previewType := filePreviewType(name); previewType != "" {
			dispositionType = "inline"
			contentType = previewType
		}
	}

	disposition := mime.FormatMediaType(dispositionType, map[string]string{"filename": name})
	if disposition == "" {
		disposition = mime.FormatMediaType(dispositionType, map[string]string{"filename": "download"})
	}
	if disposition == "" {
		disposition = dispositionType
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", disposition)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")

	http.ServeContent(w, r, name, entry.Modified, reader)
}

func filePreviewType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	case ".ogg":
		return "audio/ogg"
	default:
		return ""
	}
}

func fileFail(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errFileUploadShort), errors.Is(err, errFileUploadLong), errors.Is(err, io.ErrUnexpectedEOF):
		fail(w, http.StatusBadRequest, "上传长度与声明不符")
	case errors.Is(err, deviceindex.ErrChanged):
		fail(w, http.StatusConflict, "条目已变化，请刷新")
	case errors.Is(err, deviceindex.ErrExists):
		fail(w, http.StatusConflict, "同名条目已存在")
	case errors.Is(err, deviceindex.ErrConflict):
		fail(w, http.StatusConflict, "操作冲突，请刷新后重试")
	case errors.Is(err, deviceindex.ErrBusy):
		fail(w, http.StatusConflict, "设备正忙，请稍后重试")
	case errors.Is(err, deviceindex.ErrDenied), errors.Is(err, fs.ErrPermission):
		fail(w, http.StatusForbidden, "操作被拒绝")
	case errors.Is(err, deviceindex.ErrPath):
		fail(w, http.StatusBadRequest, "路径无效或不存在")
	case errors.Is(err, deviceindex.ErrText):
		fail(w, http.StatusBadRequest, "文本内容无效或过大")
	case errors.Is(err, deviceindex.ErrPartial):
		fail(w, http.StatusInternalServerError, "操作未完整完成")
	case errors.Is(err, deviceindex.ErrRefresh):
		fail(w, http.StatusServiceUnavailable, "设备刷新失败")
	case errors.Is(err, fs.ErrNotExist):
		fail(w, http.StatusNotFound, "文件不存在")
	case errors.Is(err, context.DeadlineExceeded):
		fail(w, http.StatusGatewayTimeout, "设备响应超时")
	case errors.Is(err, context.Canceled):
		fail(w, http.StatusRequestTimeout, "请求已取消")
	default:
		fail(w, http.StatusInternalServerError, "操作失败")
	}
}
