package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	di "github.com/cloudreve/Cloudreve/v4/pkg/deviceindex"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

type disk struct {
	Path, Label, Identity, Kind string
	Total, Free                 uint64
	System                      bool
}
type config struct {
	Link          di.Link
	Shares        []di.Volume
	Paused        bool
	SystemWriteID string `json:",omitempty"`
}
type explorerControl interface {
	run(request, di.Link) (any, error)
	rebind(di.Link)
	shutdown()
}
type manager struct {
	files            fileTasks
	localQ           *localQueue
	localDesktopTest bool
	desktop          bool
	explorer         explorerControl
	sync.Mutex
	dir, exe, legacy, location, status, msg string
	cfg                                     config
	cancel                                  context.CancelFunc
	generation                              int
	watched                                 []os.FileInfo
}

func (m *manager) load() error {
	b, e := os.ReadFile(m.location)
	if os.IsNotExist(e) {
		m.cfg.Paused = true
		b, e = os.ReadFile(filepath.Join(filepath.Dir(m.exe), ".cloudreve-link.json"))
		if os.IsNotExist(e) {
			return nil
		}
		if e != nil || json.Unmarshal(b, &m.cfg.Link) != nil {
			return errors.New("旧版配对记录无法读取，原文件已保留。")
		}
		m.legacy = m.cfg.Link.Folder
		return nil
	}
	if e != nil || json.Unmarshal(b, &m.cfg) != nil {
		return errors.New("共享配置无法读取，未启动连接。")
	}
	m.legacy = m.cfg.Link.Folder
	return nil
}
func (m *manager) save(cfg config) error {
	if e := os.MkdirAll(m.dir, 0700); e != nil {
		return e
	}
	b, e := json.Marshal(cfg)
	if e != nil {
		return e
	}
	f, e := os.CreateTemp(m.dir, ".settings-*")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(b)
	if e == nil {
		e = f.Sync()
	}
	ce := f.Close()
	if e != nil {
		return e
	}
	if ce != nil {
		return ce
	}
	if e = os.Rename(f.Name(), m.location); e != nil {
		return e
	}
	oldLink := m.cfg.Link
	m.cfg = cfg
	m.noteLocalQueueSaved(oldLink, cfg.Link)
	return nil
}
func (m *manager) stop() {
	m.generation++
	m.watched = nil
	if m.cancel != nil {
		m.cancel()
		m.cancel = nil
	}
	m.status = "paused"
	m.msg = ""
}
func (m *manager) start(cfg config, code string) {
	m.stop()
	generation := m.generation
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.status = "connecting"
	go func() {
		link := cfg.Link
		if code != "" {
			link = di.Link{Writable: true, Folder: m.legacy}
		}
		update := func(status, msg string) {
			m.Lock()
			defer m.Unlock()
			if generation == m.generation {
				m.status = status
				m.msg = msg
			}
		}
		for ctx.Err() == nil {
			// Remember the directory objects that were present at verification.
			// Reconnects still run the full volume and path checks below.
			roots := shareRootState(cfg.Shares)
			active := available(cfg.Shares)
			for i, v := range active {
				if v.Write && ((code == "" && !link.Writable) || (systemDisk(v.Path) && cfg.SystemWriteID != v.Identity)) {
					active[i].Write = false
				}
			}
			if len(active) == 0 {
				update("offline", "所选磁盘未就绪，接入后会自动重试。")
			} else {
				update("connecting", "")
				protected := append(exclusions(), m.dir, filepath.Dir(m.exe))
				if runtime.GOOS == "darwin" {
					for _, v := range active {
						if systemDisk(v.Path) {
							protected = append(protected, "/Volumes")
						}
					}
				}
				e := link.ServeVolumes(ctx, code, active, protected, func(l di.Link) error {
					m.Lock()
					defer m.Unlock()
					if generation != m.generation {
						return context.Canceled
					}
					m.files.close()
					cfg.Link = l
					if err := m.save(cfg); err != nil {
						return err
					}
					if m.explorer != nil {
						m.explorer.rebind(l)
					}
					code = ""
					return nil
				}, func() {
					m.Lock()
					if generation == m.generation {
						m.status, m.msg, m.watched = "online", "", roots
					}
					m.Unlock()
				})
				if ctx.Err() != nil {
					return
				}
				if code != "" || errors.Is(e, di.ErrUnpaired) {
					update("failed", "配对失败。请检查中心机地址、配对码有效期和配置目录写权限。")
					return
				}
				if errors.Is(e, di.ErrDenied) || errors.Is(e, di.ErrPath) {
					update("failed", "所选目录重叠、不可访问或包含受保护路径。")
					return
				}
				update("offline", "连接已断开，正在自动重试。")
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
			}
		}
	}()
}
func available(vs []di.Volume) []di.Volume {
	var active []di.Volume
	for _, v := range vs {
		if id, ok := identify(v.Path); ok && id == v.Identity {
			active = append(active, v)
		}
	}
	return active
}

// The idle connection already owns rooted filesystem handles. Check only
// the selected directory identities, without enumerating disks, reading
// children or running system utilities. A change restarts normal validation.
// These observations are never used to authorize a new root.
func shareRootState(shares []di.Volume) []os.FileInfo {
	out := make([]os.FileInfo, len(shares))
	for i, v := range shares {
		if st, err := os.Lstat(v.Path); err == nil && st.IsDir() && st.Mode()&os.ModeSymlink == 0 {
			// On Windows SameFile loads the file ID lazily. Capture it now.
			if os.SameFile(st, st) {
				out[i] = st
			}
		}
	}
	return out
}
func sameRoots(a, b []os.FileInfo) bool {
	if len(a) != len(b) {
		return false
	}
	for i, st := range a {
		if st == nil && b[i] == nil {
			continue
		}
		if st == nil || b[i] == nil || !os.SameFile(st, b[i]) {
			return false
		}
	}
	return true
}

func (m *manager) watch() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		m.Lock()
		if m.status != "online" || len(m.watched) == 0 {
			// The reconnect loop handles offline volumes independently.
			m.Unlock()
			continue
		}
		gen, prev, shares := m.generation, m.watched, m.cfg.Shares
		m.Unlock()
		if sameRoots(prev, shareRootState(shares)) {
			continue
		}
		m.Lock()
		if m.status == "online" && m.generation == gen && len(m.watched) > 0 && sameRoots(prev, m.watched) {
			m.start(m.cfg, "")
		}
		m.Unlock()
	}
}

type request struct {
	Job, Destination       string
	Offset                 int
	Size, Modified         int64
	Op, Code, Path, Letter string
	Enabled                bool
	Shares                 []di.Volume
	Items                  []localDownloadItem
	ConfirmSystemWrite     bool
}

func validate(vs []di.Volume, m *manager, writable bool) error {
	if len(vs) > 40 {
		return errors.New("一次最多选择 40 个位置。")
	}
	for i, v := range vs {
		if !filepath.IsAbs(v.Path) || v.Label == "" || strings.ContainsAny(v.Label, "/\\:\x00") || strings.HasPrefix(v.Label, ".") {
			return errors.New("请检查共享位置和名称。")
		}
		full, e := filepath.EvalSymlinks(v.Path)
		id, ok := identify(v.Path)
		if e != nil || !ok || v.Identity != id || v.Path != filepath.Clean(v.Path) || !strings.EqualFold(full, filepath.Clean(v.Path)) {
			return errors.New("磁盘已更换或目录不可访问，请刷新后重试。")
		}
		if v.Write && !writable {
			return errors.New("旧版只读配对需要重新配对才能写入。")
		}
		for _, b := range vs[:i] {
			if strings.EqualFold(v.Label, b.Label) || under(v.Path, b.Path) || under(b.Path, v.Path) {
				return errors.New("共享位置重叠或名称重复，请只保留其中一个。")
			}
		}
		for _, deny := range append(exclusions(), m.dir, filepath.Dir(m.exe)) {
			if under(deny, v.Path) {
				return errors.New("不能直接共享程序目录、配置目录或系统受保护目录。")
			}
		}
	}
	return nil
}
func under(base, p string) bool {
	if base == "" {
		return false
	}
	if runtime.GOOS == "darwin" {
		base, p = strings.ToLower(base), strings.ToLower(p)
	}
	s, e := filepath.Rel(base, p)
	return e == nil && filepath.IsLocal(s)
}
func (m *manager) action(r request) (any, error) {
	if r.Op == "library" {
		m.Lock()
		link := m.cfg.Link
		m.Unlock()
		answer, err := link.DesktopLibrary(r.Code)
		m.Lock()
		defer m.Unlock()
		if link.ID != m.cfg.Link.ID || link.Pin != m.cfg.Link.Pin {
			return nil, di.ErrUnpaired
		}
		return answer, err
	}
	if r.Op == "localQueue" {
		if !m.localPipeMode() {
			return nil, errors.New("请使用桌面客户端选择保存目录。")
		}
		return m.localQueueSubmit(r)
	}
	if r.Op == "localTasks" {
		if !m.localPipeMode() {
			return nil, errors.New("请使用桌面客户端。")
		}
		return m.localTasksAction(r)
	}
	if r.Op == "import" {
		folder := folderPicker()
		if folder == "" {
			return false, nil
		}
		m.Lock()
		defer m.Unlock()
		if m.cfg.Link.ID != "" {
			return nil, errors.New("此客户端已经配对。")
		}
		var configFile config
		for _, name := range []string{".cloudreve-disks.json", ".cloudreve-link.json"} {
			b, e := os.ReadFile(filepath.Join(folder, name))
			if os.IsNotExist(e) {
				continue
			}
			if e != nil {
				return nil, errors.New("无法读取旧配置。")
			}
			var link di.Link
			if name == ".cloudreve-disks.json" {
				e = json.Unmarshal(b, &configFile)
				link = configFile.Link
			} else {
				e = json.Unmarshal(b, &link)
			}
			_, _, invalid := net.SplitHostPort(link.Address)
			if e != nil || invalid != nil || len(link.Secret) != 64 || len(link.Pin) != 43 || link.ID == "" {
				return nil, errors.New("原配对记录无效，请重新生成配对码。")
			}
			if err := m.save(config{Link: link, Paused: true}); err != nil {
				return nil, err
			}
			m.legacy = link.Folder
			if m.explorer != nil {
				m.explorer.rebind(link)
			}
			m.stop()
			return true, nil
		}
		return nil, errors.New("目录里没有配对文件，请选择旧版 Cloudreve-Link 所在的文件夹。")
	}
	if r.Op == "pick" || r.Op == "offer" {
		var p string
		if r.Op == "pick" {
			p = folderPicker()
		} else {
			p = r.Path
			if !filepath.IsAbs(p) || filepath.Dir(p) == p || (runtime.GOOS == "windows" && len(filepath.VolumeName(p)) != 2) || strings.ContainsRune(p, 0) {
				return nil, errors.New("请选择本地文件夹。")
			}
			if _, ok := identify(p); !ok {
				return nil, errors.New("只能添加本地磁盘上的文件夹。")
			}
		}
		if p == "" {
			return nil, nil
		}
		full, e := filepath.EvalSymlinks(p)
		if e != nil {
			return nil, errors.New("目录不可用。")
		}
		d := custom(full)
		if d.Identity == "" {
			return nil, errors.New("请选择可访问的本地目录。")
		}
		return d, nil
	}
	m.Lock()
	defer m.Unlock()
	switch r.Op {
	case "filePoll", "fileList", "fileSave", "downloadStatus", "filePreview", "fileCancel", "fileDone":
		if !m.desktop {
			return nil, errors.New("请使用桌面客户端。")
		}
		return m.files.action(r, m.cfg.Link, m.dir)
	case "pairOnly":
		if m.cfg.Link.ID != "" || !m.desktop || m.status == "connecting" || len(m.cfg.Shares) != 0 {
			return nil, errors.New("当前无法仅配对，请先检查连接状态。")
		}
		secret := strings.TrimSpace(r.Code)
		if secret == "" {
			return nil, errors.New("请先粘贴配对码。")
		}
		m.stop()
		m.status = "connecting"
		gen := m.generation
		ctx, cancel := context.WithCancel(context.Background())
		m.cancel = cancel
		go func() {
			defer cancel()
			err := di.PairOnly(ctx, secret, func(l di.Link) error {
				m.Lock()
				defer m.Unlock()
				if gen != m.generation {
					return context.Canceled
				}
				if e := m.save(config{Link: l, Paused: true}); e != nil {
					return e
				}
				if m.explorer != nil {
					m.explorer.rebind(l)
				}
				return nil
			})
			m.Lock()
			defer m.Unlock()
			if gen != m.generation {
				return
			}
			if err != nil {
				m.status = "failed"
				m.msg = "配对失败，请检查地址和配对码有效期。"
			} else {
				m.status = "paused"
				m.msg = ""
			}
		}()
		return true, nil
	case "explorerState", "explorerSet", "explorerOpen", "explorerRetry":
		if m.explorer == nil {
			return nil, errors.New("当前平台不支持资源管理器挂载。")
		}
		return m.explorer.run(r, m.cfg.Link)
	case "state":
		var ds []disk
		if r.Code == "refresh" {
			ds = disks()
			if m.legacy != "" {
				ds = append(ds, custom(m.legacy))
			}
			for _, v := range m.cfg.Shares {
				seen := false
				for _, d := range ds {
					if strings.EqualFold(v.Path, d.Path) && v.Identity == d.Identity {
						seen = true
						break
					}
				}
				if !seen {
					d := custom(v.Path)
					if d.Identity != v.Identity {
						d.Kind = "missing"
						d.Identity = v.Identity
					}
					d.Label = v.Label
					ds = append(ds, d)
				}
			}
		}
		return map[string]any{"status": m.status, "message": m.msg, "address": m.cfg.Link.Address, "deliveryKey": deliveryCacheKey(m.cfg.Link), "deviceNumber": m.cfg.Link.ID[max(0, len(m.cfg.Link.ID)-6):], "paired": m.cfg.Link.ID != "", "legacy": m.legacy, "shares": m.cfg.Shares, "disks": ds, "writable": m.cfg.Link.Writable, "platform": runtime.GOOS}, nil
	case "pause":
		cfg := m.cfg
		cfg.Paused = true
		if e := m.save(cfg); e != nil {
			return nil, e
		}
		m.stop()
	case "apply":
		cfg := m.cfg
		cfg.Shares = r.Shares
		cfg.SystemWriteID = ""
		cfg.Paused = len(cfg.Shares) == 0
		r.Code = strings.TrimSpace(r.Code)
		if cfg.Paused {
			if e := m.save(cfg); e != nil {
				return nil, e
			}
			m.stop()
			return true, nil
		}
		if cfg.Link.ID == "" && r.Code == "" {
			return nil, errors.New("请先粘贴配对码。")
		}
		if e := validate(cfg.Shares, m, r.Code != "" || cfg.Link.Writable); e != nil {
			return nil, e
		}
		for _, v := range cfg.Shares {
			if v.Write && systemDisk(v.Path) {
				if !r.ConfirmSystemWrite {
					return nil, errors.New("请确认系统盘读写权限。")
				}
				cfg.SystemWriteID = v.Identity
			}
		}
		if r.Code == "" {
			if e := m.save(cfg); e != nil {
				return nil, e
			}
		}
		m.start(cfg, r.Code)
	default:
		return nil, errors.New("无效操作")
	}
	return true, nil
}
func custom(p string) disk {
	id, _ := identify(p)
	label := strings.TrimSpace(filepath.Base(p))
	if label == "" || strings.HasPrefix(label, ".") || strings.ContainsAny(label, "/\\:") {
		label = "文件夹"
	}
	return disk{Path: p, Label: label, Kind: "folder", Identity: id, System: systemDisk(p)}
}

// The macOS service speaks line-delimited JSON over its parent's pipes.
// Refuse interactive launches before reading configuration or starting a share.
func main() {
	if len(os.Args) != 2 || os.Args[1] != "--desktop-pipe" {
		return
	}
	exe, e := os.Executable()
	if e != nil {
		return
	}
	base, e := os.UserConfigDir()
	if e != nil || !filepath.IsAbs(base) {
		return
	}
	dir := filepath.Join(base, "Cloudreve Desktop Link")
	m := &manager{dir: dir, exe: exe, location: filepath.Join(dir, ".cloudreve-disks.json"), status: "paused"}
	if e = m.load(); e != nil {
		m.status = "failed"
		m.msg = e.Error()
	} else if !m.cfg.Paused && m.cfg.Link.ID != "" && len(m.cfg.Shares) > 0 {
		m.Lock()
		m.start(m.cfg, "")
		m.Unlock()
	}
	m.Lock()
	m.desktop = true
	m.explorer = newExplorer(m.dir, m.cfg.Link)
	m.Unlock()
	// Never call startLocalQueueOnPipe while holding m.Lock: queue loading
	// reads the current pairing via keyFn (which acquires m.Lock).
	m.startLocalQueueOnPipe()
	defer m.closeLocalQueue()
	if m.explorer != nil {
		defer m.explorer.shutdown()
	}
	go m.watch()
	lines := bufio.NewScanner(os.Stdin)
	lines.Buffer(make([]byte, 64*1024), (2<<20)+1024)
	out := json.NewEncoder(os.Stdout)
	for lines.Scan() {
		var in request
		if json.Unmarshal(lines.Bytes(), &in) != nil {
			if out.Encode(map[string]string{"error": "Invalid request"}) != nil {
				break
			}
			continue
		}
		data, err := m.action(in)
		if err != nil {
			if out.Encode(map[string]string{"error": err.Error()}) != nil {
				break
			}
		} else {
			if out.Encode(map[string]any{"data": data}) != nil {
				break
			}
		}
	}
	m.Lock()
	m.stop()
	m.files.close()
	m.Unlock()
}
