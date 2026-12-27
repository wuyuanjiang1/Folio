package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
)

// Local download queue shared by Windows islet-storage and macOS link-desktop.
// Write destinations reach Go only via Op=localQueue + Destination/Items, which
// the Rust host populates exclusively from its native folder picker. The UI
// Op=localTasks only accepts op=tasks or op=control inside Code.

type localDownloadItem struct {
	Path     string `json:"path"`
	Dir      bool   `json:"dir"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"`
}

type localTaskView struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Source    string `json:"source"`
	Target    string `json:"target"`
	State     string `json:"state"`
	Bytes     int64  `json:"bytes"`
	Total     int64  `json:"total"`
	Speed     int64  `json:"speed"`
	Message   string `json:"message"`
	Created   string `json:"created"`
	Files     int    `json:"files,omitempty"`
	Completed int    `json:"completed,omitempty"`
}

type localQueueRequest struct {
	Op     string `json:"op"`
	ID     string `json:"id"`
	Action string `json:"action"`
}

type queueExplorer interface {
	io.Closer
	ReadDirContext(context.Context, string) ([]os.FileInfo, error)
	StatVFS(string) (*sftp.StatVFS, error)
	Lstat(string) (os.FileInfo, error)
	Open(string) (*sftp.File, error)
}

type localPairKey struct {
	ID      string `json:"-"`
	Pin     string `json:"-"`
	Secret  string `json:"-"`
	Address string `json:"-"`
}

func sameLocalPair(a, b localPairKey) bool {
	return a.ID != "" && a.ID == b.ID && a.Pin == b.Pin && a.Secret == b.Secret && a.Address == b.Address
}

// pairDigest hashes the entire pairing identity so local-queue.json never
// persists plaintext Secret, Pin or Address. Length prefixes avoid ambiguity.
func pairDigest(k localPairKey) string {
	h := sha256.New()
	for _, field := range []string{k.ID, k.Pin, k.Secret, k.Address} {
		_, _ = io.WriteString(h, strconv.Itoa(len(field))+":")
		_, _ = io.WriteString(h, field)
		_, _ = io.WriteString(h, "|")
	}
	return hex.EncodeToString(h.Sum(nil))
}

type localFileSpec struct {
	RemoteRel string `json:"rel"` // slash-separated path relative to batch Source root ("" = root itself)
	LocalRel  string `json:"localRel"`
	Part      string `json:"part,omitempty"` // private staging basename only (validated)
	Size      int64  `json:"size"`
	Modified  int64  `json:"modified"`
}

type localBatch struct {
	ID          string          `json:"id"`
	Name        string          `json:"name"`
	Source      string          `json:"source"`
	DestRoot    string          `json:"destRoot"`
	Key         localPairKey    `json:"-"`
	PairHash    string          `json:"-"`
	Created     time.Time       `json:"created"`
	State       string          `json:"state"`
	Message     string          `json:"message"`
	Dir         bool            `json:"dir"`
	Folder      string          `json:"folder,omitempty"`
	Directories []string        `json:"directories,omitempty"`
	Items       []localFileSpec `json:"items"`
	Done        map[string]bool `json:"done"`
	Total       int64           `json:"total"`
	Bytes       int64           `json:"bytes"`

	resumeOnExit bool
	mu           sync.Mutex
	running      bool
	cancel       context.CancelFunc
	pauseReq     bool
	canceled     bool
	parts        map[string]int64 // LocalRel -> partial bytes on disk
	dirs         []string         // relative dirs created by this batch, for cancel cleanup
	rate         rateMeter
}

type localBatchDisk struct {
	ID          string          `json:"id"`
	Name        string          `json:"name"`
	Source      string          `json:"source"`
	DestRoot    string          `json:"destRoot"`
	PairHash    string          `json:"pairHash"`
	Created     time.Time       `json:"created"`
	State       string          `json:"state"`
	Message     string          `json:"message"`
	Dir         bool            `json:"dir"`
	Folder      string          `json:"folder,omitempty"`
	Directories []string        `json:"directories,omitempty"`
	Items       []localFileSpec `json:"items"`
	Done        []string        `json:"done,omitempty"`
	Total       int64           `json:"total"`
}

type localQueue struct {
	mu            sync.Mutex
	batches       map[string]*localBatch
	order         []string
	stateDir      string
	exeDir        string
	denysFn       func() []string
	openFn        func(context.Context, localPairKey) (queueExplorer, error)
	keyFn         func() localPairKey
	publishFn     func(string, string) error
	sem           chan struct{}
	workCtx       context.Context
	workStop      context.CancelFunc
	closed        bool
	restoreOnce   sync.Once
	persistWG     sync.WaitGroup
	saveScheduled bool
	newID         func() string
}

const (
	localBatchLimit    = 100
	localMaxTasks      = 200
	localMaxFilesBatch = 50000
	localChunkSize     = 256 * 1024
	localConcurrency   = 2
)

var (
	errLocalPaused   = errors.New("任务已暂停。")
	errSourceChanged = errors.New("源文件已变化，请重新选择下载")
	errDestOffline   = errors.New("保存目录暂不可用（目标磁盘可能未挂载或已断开），请检查目标磁盘后点击重试。")
	errSourceDenied  = errors.New("尚未获得浏览授权或配对已失效，请在中心确认「客户端浏览」权限。")
	errNetTemporary  = errors.New("连接中断，将从已保存字节断点续传。")
	errLocalFatal    = errors.New("local-fatal")
)

func fatalLocal(msg string) error { return fmt.Errorf("%w: %s", errLocalFatal, msg) }

func newLocalQueue(stateDir, exeDir string, denysFn func() []string,
	openFn func(context.Context, localPairKey) (queueExplorer, error),
	keyFn func() localPairKey, publishFn func(string, string) error) *localQueue {
	ctx, cancel := context.WithCancel(context.Background())
	q := &localQueue{
		batches:   map[string]*localBatch{},
		stateDir:  stateDir,
		exeDir:    exeDir,
		denysFn:   denysFn,
		openFn:    openFn,
		keyFn:     keyFn,
		publishFn: publishFn,
		sem:       make(chan struct{}, localConcurrency),
		workCtx:   ctx,
		workStop:  cancel,
		newID:     randomLocalHex,
	}
	q.loadPersisted()
	return q
}

func randomLocalHex() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func (q *localQueue) restore() {
	q.restoreOnce.Do(func() { q.restoreInner() })
}

func (q *localQueue) restoreInner() {
	// Fetch pairing BEFORE acquiring q.mu so we never hold q.mu while keyFn
	// acquires m.Lock (m.save holds m.Lock and may take q.mu via onPairChanged).
	nowKey := q.keyFn()
	nowHash := pairDigest(nowKey)
	q.mu.Lock()
	var resume []*localBatch
	for _, id := range q.order {
		b := q.batches[id]
		b.mu.Lock()
		if b.PairHash != nowHash || !sameLocalPair(b.Key, nowKey) {
			b.State = "canceled"
			b.canceled = true
			b.Message = "配对已变更，原任务已停用。"
		} else if b.State == "queued" && !b.running {
			b.Message = ""
			resume = append(resume, b)
		}
		b.mu.Unlock()
	}
	q.mu.Unlock()
	for _, b := range resume {
		q.startBatch(b)
	}
}

func (q *localQueue) close() {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	q.closed = true
	all := make([]*localBatch, 0, len(q.batches))
	for _, id := range q.order {
		if b := q.batches[id]; b != nil {
			all = append(all, b)
		}
	}
	q.mu.Unlock()
	for _, b := range all {
		b.mu.Lock()
		if b.State != "done" && b.State != "failed" && b.State != "canceled" {
			b.resumeOnExit = b.State != "paused" && !b.pauseReq
			b.State = "paused"
			if b.resumeOnExit {
				b.Message = "程序退出，已保留断点进度。"
			}
		}
		if b.cancel != nil {
			b.cancel()
		}
		b.mu.Unlock()
	}
	q.workStop()
	deadline := time.Now().Add(2500 * time.Millisecond)
	for _, b := range all {
		for time.Now().Before(deadline) {
			b.mu.Lock()
			running := b.running
			b.mu.Unlock()
			if !running {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
	}
	q.persistWG.Wait()
	q.mu.Lock()
	q.persistLockedForce()
	q.mu.Unlock()
}

// onPairChanged cancels active work immediately when pairing changes so a task
// never keeps reading under a revoked or different identity. Safe to call
// while manager.mu is held (never locks manager.mu).
func (q *localQueue) onPairChanged(now localPairKey) {
	if q == nil {
		return
	}
	q.mu.Lock()
	list := make([]*localBatch, 0, len(q.batches))
	for _, id := range q.order {
		if b := q.batches[id]; b != nil {
			list = append(list, b)
		}
	}
	q.mu.Unlock()
	for _, b := range list {
		b.mu.Lock()
		if b.State == "done" || b.State == "canceled" || b.State == "failed" {
			b.mu.Unlock()
			continue
		}
		if !sameLocalPair(b.Key, now) {
			b.canceled = true
			b.State = "canceled"
			b.Message = "配对已变更或断开，任务已取消。"
			if b.cancel != nil {
				b.cancel()
			}
			go b.cleanupCancelled(q)
		}
		b.mu.Unlock()
	}
}

func (q *localQueue) denyRoots() []string {
	var out []string
	if q.denysFn != nil {
		out = append(out, q.denysFn()...)
	}
	if q.stateDir != "" {
		out = append(out, q.stateDir)
	}
	if q.exeDir != "" {
		out = append(out, q.exeDir)
	}
	return out
}

func sameLocalPath(a, b string) bool {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func localPathUnder(base, p string) bool {
	if base == "" || p == "" {
		return false
	}
	if sameLocalPath(base, p) {
		return true
	}
	rel, err := filepath.Rel(filepath.Clean(base), filepath.Clean(p))
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

func localProtectedName(name string) bool {
	s := strings.ToLower(strings.TrimRight(name, " ."))
	switch s {
	case "", ".", "..", "system volume information", "$recycle.bin", "recycler", "$extend", "$mft",
		"windows", "windows.old", "winnt", "program files", "program files (x86)", "program files (arm)",
		"programdata", "appdata", "application data", "local settings", "winsxs", "system32", "syswow64",
		"boot", "boot.ini", "bootmgr", "bootnxt", "efi", "recovery", "config.msi", "desktop.ini", "thumbs.db",
		"autorun.inf", "ntuser.dat", "ntldr", "pagefile.sys", "hiberfil.sys", "swapfile.sys",
		"system", "library", "applications", "private", "usr", "etc", "bin", "sbin", "var", "dev",
		"cores", "network", "mach_kernel", "opt", "tmp", "proc", "sys", "home", "users", "lost+found",
		"authorized_keys", "authorized_keys2", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "shadow", "gshadow", "sudoers":
		return true
	}
	for _, pre := range []string{"ntuser.", "usrclass."} {
		if strings.HasPrefix(s, pre) {
			return true
		}
	}
	if strings.HasSuffix(s, ".sys") || strings.HasSuffix(s, ".efi") || strings.HasSuffix(s, ".keychain-db") {
		return true
	}
	stem := s
	if i := strings.IndexByte(stem, '.'); i >= 0 {
		stem = stem[:i]
	}
	switch stem {
	case "con", "prn", "aux", "nul", "conin$", "conout$":
		return true
	}
	if len(stem) == 4 && (strings.HasPrefix(stem, "com") || strings.HasPrefix(stem, "lpt")) && stem[3] >= '1' && stem[3] <= '9' {
		return true
	}
	return false
}

func localSafeComponent(name string) bool {
	return name != "" && name != "." && name != ".." &&
		!strings.HasPrefix(name, ".") && !strings.HasSuffix(name, ".") &&
		strings.TrimSpace(name) == name &&
		!strings.ContainsAny(name, "/\\:\x00\r\n") &&
		!localProtectedName(name)
}

// Managed volumes expose virtual home/Users directories. They may occur
// in remote paths and inside a chosen download directory, never as the
// destination root itself. All protected files and hidden entries stay blocked.
func downloadPart(name string, directory bool) bool {
	return localSafeComponent(name) || directory && (strings.EqualFold(name, "home") || strings.EqualFold(name, "users"))
}

func remoteExplorerPath(p string) (string, string, error) {
	if p == "" || len(p) > 4096 || strings.HasPrefix(p, "/") ||
		strings.ContainsAny(p, "\\\x00\r\n") || !fs.ValidPath(p) {
		return "", "", errors.New("远端路径无效，请刷新后重试。")
	}
	label, rel, _ := strings.Cut(p, "/")
	if !downloadPart(label, true) {
		return "", "", errors.New("设备根标签无效，请刷新索引后重试。")
	}
	if rel != "" {
		for _, part := range strings.Split(rel, "/") {
			if !downloadPart(part, true) {
				return "", "", errors.New("远端路径包含受保护或不支持的文件，无法下载。")
			}
		}
	}
	full := "/" + label
	if rel != "" {
		full += "/" + rel
	}
	return label, full, nil
}

func (q *localQueue) validateLocalDestination(dest string) (string, error) {
	clean, err := q.validateLocalDestinationLexical(dest)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(clean)
	if os.IsNotExist(err) {
		return "", errDestOffline
	}
	if err != nil || !sameLocalPath(resolved, clean) {
		return "", errors.New("保存目录不能经过符号链接或链接目录。")
	}
	st, err := os.Lstat(clean)
	if os.IsNotExist(err) {
		return "", errDestOffline
	}
	if err != nil || !st.IsDir() || st.Mode()&fs.ModeSymlink != 0 {
		return "", errors.New("所选保存目录不可用。")
	}
	if !localDirAttrsOK(clean) {
		return "", errors.New("系统或受保护目录不能作为下载位置。")
	}
	return clean, nil
}

// Missing components are allowed only for preserving an unavailable
// volume's manifest. The actual destination must exist before any write.
func (q *localQueue) validateLocalDestinationLexical(dest string) (string, error) {
	if dest == "" || strings.ContainsAny(dest, "\x00\r\n") || !filepath.IsAbs(dest) || filepath.Clean(dest) != dest {
		return "", errors.New("无效的本机保存目录。")
	}
	clean := filepath.Clean(dest)
	if filepath.Dir(clean) == clean || systemDisk(clean) {
		return "", errors.New("不能保存到磁盘根目录。")
	}
	if runtime.GOOS == "windows" {
		vol := filepath.VolumeName(clean)
		if len(vol) != 2 || vol[1] != ':' {
			return "", errors.New("请选择本机磁盘上的目录。")
		}
	}
	leaf := filepath.Base(clean)
	if localProtectedName(leaf) || strings.HasPrefix(leaf, ".") ||
		strings.EqualFold(leaf, "Library") || strings.EqualFold(leaf, "AppData") || strings.EqualFold(leaf, "LaunchAgents") {
		return "", errors.New("系统、应用配置或隐藏目录不能作为下载位置。")
	}
	for _, blocked := range append(exclusions(), q.denyRoots()...) {
		if localPathUnder(blocked, clean) {
			return "", errors.New("不能保存到系统保留、应用或配置目录。")
		}
	}
	// Walk all existing ancestors of clean: if any component exists, it must
	// be a real directory (not a symlink). Missing ancestors mean volume offline.
	cur := clean
	for {
		st, err := os.Lstat(cur)
		if err == nil {
			if !st.IsDir() || st.Mode()&fs.ModeSymlink != 0 {
				return "", errors.New("目标路径包含符号链接或非目录组件。")
			}
		} else if !os.IsNotExist(err) {
			return "", errors.New("目标目录状态不可读。")
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return clean, nil
}

func safeLocalJoin(root, rel string) (string, error) {
	if !fs.ValidPath(rel) || rel == "." || strings.HasPrefix(rel, "/") ||
		strings.Contains(rel, "\\") || strings.ContainsRune(rel, '\x00') {
		return "", errors.New("本地相对路径无效。")
	}
	cleanRoot := filepath.Clean(root)
	if st, err := os.Lstat(cleanRoot); err != nil || !st.IsDir() || st.Mode()&fs.ModeSymlink != 0 {
		return "", errors.New("保存目录已变更。")
	}
	full := filepath.Join(cleanRoot, filepath.FromSlash(rel))
	relCheck, err := filepath.Rel(cleanRoot, full)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) || filepath.IsAbs(relCheck) {
		return "", errors.New("目标路径超出所选目录。")
	}
	cur := cleanRoot
	parts := strings.Split(filepath.ToSlash(relCheck), "/")
	for i := 0; i < len(parts)-1; i++ {
		cur = filepath.Join(cur, parts[i])
		st, lerr := os.Lstat(cur)
		if os.IsNotExist(lerr) {
			continue
		}
		if lerr != nil || st.Mode()&fs.ModeSymlink != 0 || !st.IsDir() {
			return "", errors.New("目标路径包含符号链接或非目录组件。")
		}
	}
	return full, nil
}

func uniqueLocalRel(root, rel string, reserved map[string]bool, directory bool) (string, error) {
	if !fs.ValidPath(rel) || rel == "." || strings.HasPrefix(rel, "/") {
		return "", errors.New("本地文件名无效。")
	}
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		if !downloadPart(part, directory || i < len(parts)-1) {
			return "", errors.New("远端文件名不适合保存到本机（含隐藏或系统名称）。")
		}
	}
	dir, base := path.Dir(rel), path.Base(rel)
	ext, stem := "", base
	if i := strings.LastIndexByte(base, '.'); i > 0 {
		stem, ext = base[:i], base[i:]
	}
	if len([]rune(stem)) > 160 {
		stem = string([]rune(stem)[:160])
	}
	for n := 0; n < 10000; n++ {
		name := base
		if n > 0 {
			name = fmt.Sprintf("%s (%d)%s", stem, n, ext)
		}
		cand := name
		if dir != "." {
			cand = path.Join(dir, name)
		}
		k := localKeyOf(cand)
		if reserved != nil && (reserved[k] || reserved["d\x00"+k]) {
			continue
		}
		full, err := safeLocalJoin(root, cand)
		if err != nil {
			return "", err
		}
		if _, lerr := os.Lstat(full); lerr == nil {
			continue
		} else if !os.IsNotExist(lerr) {
			return "", errors.New("无法检查本机目标文件状态。")
		}
		if reserved != nil {
			reserved[k] = true
			for pd := path.Dir(cand); pd != "." && pd != "/"; pd = path.Dir(pd) {
				reserved["d\x00"+localKeyOf(pd)] = true
			}
		}
		return cand, nil
	}
	return "", errors.New("同名文件过多，请更换保存目录。")
}

// ---------- Submission ----------

func (q *localQueue) submit(key localPairKey, items []localDownloadItem, dest string) error {
	if key.ID == "" {
		return errors.New("请先完成中心配对。")
	}
	if len(items) == 0 || len(items) > localBatchLimit {
		return errors.New("一次可下载 1 至 100 项。")
	}
	root, err := q.validateLocalDestination(dest)
	if err != nil {
		return err
	}
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return errors.New("本地下载服务已关闭。")
	}
	active := 0
	for _, id := range q.order {
		b := q.batches[id]
		b.mu.Lock()
		switch b.State {
		case "queued", "running", "waiting", "paused", "verifying":
			active++
		}
		b.mu.Unlock()
	}
	q.mu.Unlock()
	if active >= localMaxTasks {
		return errors.New("本地下载任务过多，请先清理部分任务。")
	}

	// Dedup against active batches with identical source and destination root:
	// if the user submits the exact same single file/folder into the same folder
	// while it is already queued/running/paused, don't duplicate it.
	ctx, cancel := context.WithTimeout(q.workCtx, 18*time.Second)
	defer cancel()
	client, err := q.openExplorer(ctx, key)
	if err != nil {
		mapped := mapLocalExplorerError(err)
		if errors.Is(mapped, errSourceDenied) || strings.Contains(mapped.Error(), "配对") {
			return mapped
		}
		return errors.New("无法连接中心服务器读取远端项目，请检查网络后重试。")
	}
	defer client.Close()
	stop := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer stop()
	reserved := map[string]bool{}
	submitted := map[string]bool{}
	var created []*localBatch
	for _, item := range items {
		if submitted[item.Path] {
			continue
		}
		submitted[item.Path] = true
		if item.Size < 0 || item.Size > 1<<62 {
			return errors.New("无效的文件大小。")
		}
		_, fullRemote, err := remoteExplorerPath(item.Path)
		if err != nil {
			return err
		}
		st, serr := client.Lstat(fullRemote)
		if serr != nil {
			if mapLocalExplorerError(serr) == errSourceDenied || isPermissionOrNotFound(serr) {
				return errors.New("无法读取远端项目，请确认设备在线且具有客户端浏览权限。")
			}
			return errors.New("无法连接中心服务器读取远端项目，请检查网络后重试。")
		}
		if st.Mode()&fs.ModeSymlink != 0 {
			return errors.New("不支持下载符号链接。")
		}
		isDir := st.IsDir()
		if isDir != item.Dir || !isDir && (!st.Mode().IsRegular() || st.Size() != item.Size || item.Modified != 0 && st.ModTime().Unix() != item.Modified) {
			return errors.New("远端项目已变化，请刷新索引后重试。")
		}

		trimmed := strings.TrimPrefix(fullRemote, "/")
		labelPart := strings.SplitN(trimmed, "/", 2)[0]
		baseName := labelPart
		if strings.Contains(trimmed, "/") {
			baseName = path.Base(fullRemote)
		}
		if !downloadPart(baseName, isDir) {
			return errors.New("顶层名称不适合保存到本机。")
		}

		// Deduplicate identical non-terminal task for same source + folder.
		q.mu.Lock()
		var dup *localBatch
		for _, id := range q.order {
			ob := q.batches[id]
			ob.mu.Lock()
			if ob.Source == item.Path && sameLocalPath(ob.DestRoot, root) &&
				ob.State != "failed" && ob.State != "canceled" && ob.State != "done" {
				dup = ob
			}
			ob.mu.Unlock()
			if dup != nil {
				break
			}
		}
		q.mu.Unlock()
		if dup != nil {
			continue
		}

		b := &localBatch{
			ID: q.newID(), Name: baseName, Source: item.Path, DestRoot: root,
			Key: key, PairHash: pairDigest(key), Created: time.Now(), State: "queued", Dir: isDir,
			Done: map[string]bool{}, parts: map[string]int64{},
		}
		loc, err := uniqueLocalRel(root, baseName, reserved, isDir)
		if err != nil {
			return err
		}
		if isDir {
			// Never walk a tree on the pipe thread. The batch runner can
			// be paused or canceled while it enumerates the folder.
			b.Folder = loc
			b.Message = "等待扫描文件夹"
		} else {
			b.Items = []localFileSpec{{LocalRel: loc, Size: st.Size(), Modified: st.ModTime().Unix()}}
			b.Total = st.Size()
		}
		created = append(created, b)
	}

	if len(created) == 0 {
		return nil // all were duplicates already queued
	}
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return errors.New("本地下载服务已关闭。")
	}
	active = 0
	for _, b := range q.batches {
		b.mu.Lock()
		if b.State != "done" && b.State != "canceled" && b.State != "failed" {
			active++
		}
		b.mu.Unlock()
	}
	if active+len(created) > localMaxTasks {
		q.mu.Unlock()
		return errors.New("下载任务过多，请减少选择的项目。")
	}
	for _, b := range created {
		q.batches[b.ID] = b
		q.order = append(q.order, b.ID)
	}
	q.trimLocked()
	q.persistLocked()
	q.mu.Unlock()

	for _, b := range created {
		q.startBatch(b)
	}
	return nil
}

func walkRemoteFiles(ctx context.Context, client queueExplorer, baseRemote, rel string, visit func(string, os.FileInfo) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(rel) > 4096 || strings.Count(rel, "/") > 64 {
		return fatalLocal("文件夹层级过深，请选择子目录下载。")
	}
	dirPath := baseRemote
	if rel != "" {
		dirPath = baseRemote + "/" + rel
	}
	entries, err := client.ReadDirContext(ctx, dirPath)
	if err != nil {
		if isPermissionOrNotFound(err) {
			return fatalLocal("远端文件夹已不可用，请检查访问权限。")
		}
		return errNetTemporary
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, st := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := st.Name()
		if strings.ContainsAny(name, "/\\") {
			return fatalLocal("远端目录包含非法文件名。")
		}
		if !downloadPart(name, st.IsDir()) || st.Mode()&fs.ModeSymlink != 0 {
			continue
		}
		subRel := name
		if rel != "" {
			subRel = path.Join(rel, name)
		}
		if !st.IsDir() && !st.Mode().IsRegular() {
			continue
		}
		if err := visit(subRel, st); err != nil {
			return err
		}
		if st.IsDir() {
			lst, err := client.Lstat(baseRemote + "/" + subRel)
			if err != nil || !lst.IsDir() || lst.Mode()&fs.ModeSymlink != 0 {
				return errSourceChanged
			}
			if err := walkRemoteFiles(ctx, client, baseRemote, subRel, visit); err != nil {
				return err
			}
		}
	}
	return nil
}

// A complete plan, including empty directories, is published all at once.
// Slash-separated paths stay portable until safeLocalJoin materializes them.
func (q *localQueue) prepareFolder(ctx context.Context, b *localBatch, client queueExplorer) error {
	b.mu.Lock()
	planned := len(b.Directories) > 0 || len(b.Items) > 0
	b.mu.Unlock()
	if !planned {
		b.setStateUnlessStopped("running", "正在扫描文件夹…")
		_, root, err := remoteExplorerPath(b.Source)
		if err != nil {
			return errSourceDenied
		}
		st, err := client.Lstat(root)
		if err != nil {
			if isPermissionOrNotFound(err) {
				return errSourceDenied
			}
			return errNetTemporary
		}
		if !st.IsDir() || st.Mode()&fs.ModeSymlink != 0 {
			return errSourceChanged
		}
		dirs := []string{b.Folder}
		var files []localFileSpec
		reserved := map[string]bool{}
		dirNames := map[string]string{"": b.Folder}
		var total int64
		err = walkRemoteFiles(ctx, client, root, "", func(rel string, st os.FileInfo) error {
			if len(dirs)+len(files) >= localMaxFilesBatch {
				return fatalLocal("文件夹内项目过多，请分目录下载。")
			}
			parent := path.Dir(rel)
			if parent == "." {
				parent = ""
			}
			base, ok := dirNames[parent]
			if !ok {
				return errSourceChanged
			}
			loc, e := uniqueLocalRel(b.DestRoot, path.Join(base, path.Base(rel)), reserved, st.IsDir())
			if e != nil {
				return fatalLocal(e.Error())
			}
			if st.IsDir() {
				dirs = append(dirs, loc)
				dirNames[rel] = loc
			} else {
				if st.Size() < 0 || st.Size() > 1<<62-total {
					return fatalLocal("文件夹大小超出支持范围。")
				}
				files = append(files, localFileSpec{RemoteRel: rel, LocalRel: loc, Size: st.Size(), Modified: st.ModTime().Unix()})
				total += st.Size()
			}
			return nil
		})
		if err != nil {
			return err
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		b.mu.Lock()
		b.Items, b.Directories, b.Total = files, dirs, total
		b.Message = ""
		b.mu.Unlock()
		// Persist the full folder plan synchronously before creating directories
		// or part files so crash recovery adopts the exact planned LocalRel names.
		q.persistSyncNow()
	}
	for _, dir := range b.Directories {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := b.ensureLocalDir(path.Join(dir, "entry")); err != nil {
			return fatalLocal(err.Error())
		}
	}
	return nil
}

// ---------- Persistence ----------

func (q *localQueue) persistPath() string {
	if q.stateDir == "" {
		return ""
	}
	return filepath.Join(q.stateDir, "local-queue.json")
}

// persistLocked: caller holds q.mu. Takes b.mu briefly per batch. No code path
// holds b.mu and then acquires q.mu (lock order is always q.mu -> b.mu).
func (q *localQueue) persistLocked() {
	if q.closed {
		return
	}
	q.persistLockedForce()
}

func (q *localQueue) persistLockedForce() {
	p := q.persistPath()
	if p == "" {
		return
	}
	disk := make([]localBatchDisk, 0, len(q.order))
	for _, id := range q.order {
		b := q.batches[id]
		if b == nil {
			continue
		}
		b.mu.Lock()
		done := make([]string, 0, len(b.Done))
		for k, v := range b.Done {
			if v {
				done = append(done, k)
			}
		}
		sort.Strings(done)
		state := b.State
		if b.pauseReq && !b.canceled {
			state = "paused"
		}
		if b.resumeOnExit && state == "paused" {
			state = "queued"
		}
		disk = append(disk, localBatchDisk{
			ID: b.ID, Name: b.Name, Source: b.Source, DestRoot: b.DestRoot, PairHash: b.PairHash,
			Created: b.Created, State: state, Message: b.Message, Dir: b.Dir, Folder: b.Folder, Directories: b.Directories,
			Items: append([]localFileSpec(nil), b.Items...), Done: done, Total: b.Total,
		})
		b.mu.Unlock()
	}
	blob, err := json.Marshal(disk)
	if err != nil || len(blob) > 16<<20 {
		return
	}
	if err := os.MkdirAll(q.stateDir, 0700); err != nil {
		return
	}
	// Unique O_EXCL temp file in private stateDir; never write a predictable .tmp path.
	tmpFile, err := os.CreateTemp(q.stateDir, ".local-queue-save-*")
	if err != nil {
		return
	}
	tmpName := tmpFile.Name()
	defer os.Remove(tmpName)
	_ = tmpFile.Chmod(0600)
	if _, err := tmpFile.Write(blob); err != nil {
		_ = tmpFile.Close()
		return
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return
	}
	if err := tmpFile.Close(); err != nil {
		return
	}
	if err := os.Rename(tmpName, p); err != nil {
		return
	}
}

// persistSyncNow saves critical state changes (new part names, LocalRel renames,
// manifest plan updates) immediately so a crash cannot lose part references.
// It never runs under b.mu: callers mutate under b.mu, unlock, then call this.
// Lock order remains q.mu -> b.mu and matches persistAsync.
func (q *localQueue) persistSyncNow() {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	q.persistWG.Add(1)
	q.persistLockedForce()
	q.persistWG.Done()
	q.mu.Unlock()
}

// Coalesce progress records from a folder of small files. close() always
// waits for the outstanding save and flushes the final state synchronously.
func (q *localQueue) persistAsync() {
	q.mu.Lock()
	if q.closed || q.saveScheduled {
		q.mu.Unlock()
		return
	}
	q.saveScheduled = true
	q.persistWG.Add(1)
	q.mu.Unlock()
	time.AfterFunc(125*time.Millisecond, func() {
		defer q.persistWG.Done()
		q.mu.Lock()
		defer q.mu.Unlock()
		q.saveScheduled = false
		q.persistLocked()
	})
}

func validBatchID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for _, c := range id {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func validPersistedRel(rel string, allowEmpty, directory bool) bool {
	if rel == "" {
		return allowEmpty
	}
	if len(rel) > 4096 || !fs.ValidPath(rel) || strings.HasPrefix(rel, "/") || strings.ContainsAny(rel, "\\\x00\r\n") {
		return false
	}
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		if !downloadPart(part, directory || i < len(parts)-1) {
			return false
		}
	}
	return true
}

func (q *localQueue) loadPersisted() {
	p := q.persistPath()
	if p == "" {
		return
	}
	// Refuse a symlink or non-regular file at the state path.
	if st, lerr := os.Lstat(p); lerr != nil || !st.Mode().IsRegular() || st.Mode()&fs.ModeSymlink != 0 || st.Size() > 16<<20 {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil || len(raw) > 16<<20 {
		return
	}
	var disk []localBatchDisk
	if json.Unmarshal(raw, &disk) != nil {
		return
	}
	// Read trusted current pairing without holding q.mu (keyFn locks m.Lock).
	curKey := q.keyFn()
	curHash := pairDigest(curKey)
	changed := false
	for _, d := range disk {
		// Only current pairing tasks are kept and displayed. Old-pair records and
		// legacy plaintext "key" records (PairHash empty) are dropped & rewritten.
		if d.PairHash == "" || d.PairHash != curHash || curKey.ID == "" {
			changed = true
			continue
		}
		if !validBatchID(d.ID) || q.batches[d.ID] != nil || !d.Dir && (len(d.Items) != 1 || len(d.Directories) != 0) || d.Dir && !downloadPart(d.Folder, true) || len(d.Items)+len(d.Directories) > localMaxFilesBatch {
			changed = true
			continue
		}
		if !downloadPart(d.Name, d.Dir) {
			changed = true
			continue
		}
		if _, _, rerr := remoteExplorerPath(d.Source); rerr != nil {
			changed = true
			continue
		}
		destRoot, derr := q.validateLocalDestination(d.DestRoot)
		destOffline := false
		if derr != nil {
			// Preserve tasks whose target volume is merely unmounted right now,
			// but still enforce strict lexical/symlink/exclusion safety so a
			// tampered manifest can never smuggle a path that becomes dangerous.
			if !errors.Is(derr, errDestOffline) {
				changed = true
				continue
			}
			lexRoot, lerr := q.validateLocalDestinationLexical(d.DestRoot)
			if lerr != nil || lexRoot != filepath.Clean(d.DestRoot) {
				changed = true
				continue
			}
			destRoot = lexRoot
			destOffline = true
		}
		seenKeys := map[string]bool{}
		total := int64(0)
		valid := true
		for _, dir := range d.Directories {
			if !validPersistedRel(dir, false, true) || dir != d.Folder && !strings.HasPrefix(dir, d.Folder+"/") || seenKeys[localKeyOf(dir)] {
				valid = false
				break
			}
			seenKeys[localKeyOf(dir)] = true
		}
		for _, it := range d.Items {
			if !validPersistedRel(it.LocalRel, false, false) || !validPersistedRel(it.RemoteRel, true, false) ||
				it.Size < 0 || it.Size > 1<<62-total || seenKeys[localKeyOf(it.LocalRel)] ||
				d.Dir && !strings.HasPrefix(it.LocalRel, d.Folder+"/") || !d.Dir && it.RemoteRel != "" {
				valid = false
				break
			}
			seenKeys[localKeyOf(it.LocalRel)] = true
			if !destOffline {
				// When the volume is present, also verify no symlink ancestors exist.
				if _, jerr := safeLocalJoin(destRoot, it.LocalRel); jerr != nil {
					valid = false
					break
				}
			}
			total += it.Size
		}
		if !valid {
			changed = true
			continue
		}
		doneSet := map[string]bool{}
		for _, k := range d.Done {
			if validPersistedRel(k, false, false) && seenKeys[localKeyOf(k)] {
				doneSet[k] = true
			} else {
				changed = true
			}
		}
		switch d.State {
		case "done", "failed", "canceled", "paused", "queued", "running", "waiting", "verifying":
		default:
			changed = true
			continue
		}
		b := &localBatch{
			ID: d.ID, Name: d.Name, Source: d.Source, DestRoot: destRoot, Key: curKey, PairHash: curHash,
			Created: d.Created, State: d.State, Message: d.Message, Dir: d.Dir, Folder: d.Folder, Directories: d.Directories,
			Items: d.Items, Done: doneSet, parts: map[string]int64{}, Total: total,
		}
		if b.Created.IsZero() || b.Created.After(time.Now().Add(24*time.Hour)) {
			b.Created = time.Now()
		}
		// Never touch disk under a missing/unmounted DestRoot: safeLocalJoin
		// refuses a non-existent root, and Part refs stay intact until the user
		// explicitly retries after remounting.
		if destOffline {
			// Offline-volume tasks stay manual-resume only (never auto-started by
			// restore while the destination disk is absent). Cancel remains allowed
			// and never touches disk until Destination is safely mounted again.
			switch b.State {
			case "done":
			case "canceled":
				b.canceled = true
			case "paused", "failed":
			default:
				b.State = "failed"
				b.Message = "保存目录暂不可用（目标磁盘未挂载），重新挂载磁盘后可点击重试继续。"
			}
		} else {
			b.reconcilePartsLocked()
			switch b.State {
			case "canceled":
				b.canceled = true
				b.removeUnfinishedPartsLocked()
			case "queued", "running", "waiting", "verifying":
				b.State = "queued"
			}
		}
		q.batches[b.ID] = b
		q.order = append(q.order, b.ID)
	}
	q.trimLocked()
	if changed {
		q.persistLockedForce()
	}
}

func (q *localQueue) trimLocked() {
	for len(q.order) > localMaxTasks {
		removed := false
		for i, id := range q.order {
			b := q.batches[id]
			b.mu.Lock()
			terminal := b.State == "done" || b.State == "canceled" || b.State == "failed"
			b.mu.Unlock()
			if terminal {
				delete(q.batches, id)
				q.order = append(q.order[:i], q.order[i+1:]...)
				removed = true
				break
			}
		}
		if !removed {
			break
		}
	}
}

// ---------- Task snapshots and control ----------

func (b *localBatch) messageIfEmptyLocked(s string) {
	if b.Message == "" {
		b.Message = s
	}
}

func (b *localBatch) snapshot(now time.Time) localTaskView {
	b.mu.Lock()
	defer b.mu.Unlock()
	speed := int64(0)
	if b.State == "running" {
		speed, _ = b.rate.read(now, b.Bytes)
	}
	created := b.Created
	if created.IsZero() {
		created = time.Now()
	}
	v := localTaskView{
		ID: b.ID, Name: b.Name, Source: b.Source, Target: b.Name,
		State: b.State, Bytes: b.Bytes, Total: b.Total, Speed: speed,
		Message: b.Message, Created: created.UTC().Format(time.RFC3339Nano),
	}
	if b.Dir || len(b.Items) > 1 {
		v.Files = len(b.Items)
		v.Completed = len(b.Done)
	}
	return v
}

func (q *localQueue) action(code string, key localPairKey) (any, error) {
	if len(code) > 64<<10 {
		return nil, errors.New("请求内容过大。")
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(code), &raw); err != nil {
		return nil, errors.New("无效的本机任务请求。")
	}
	for k := range raw {
		switch k {
		case "op", "id", "action":
		default:
			return nil, errors.New("本机任务请求包含不支持的字段。")
		}
	}
	var req localQueueRequest
	if err := json.Unmarshal([]byte(code), &req); err != nil {
		return nil, errors.New("无效的本机任务请求。")
	}
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return nil, errors.New("本地下载服务已关闭。")
	}
	switch req.Op {
	case "tasks":
		if req.ID != "" || req.Action != "" {
			q.mu.Unlock()
			return nil, errors.New("无效的任务查询参数。")
		}
		list := make([]*localBatch, 0, len(q.order))
		for _, id := range q.order {
			if b := q.batches[id]; b != nil {
				list = append(list, b)
			}
		}
		q.mu.Unlock()
		sort.SliceStable(list, func(i, j int) bool {
			if list[i].Created.Equal(list[j].Created) {
				return list[i].ID > list[j].ID
			}
			return list[i].Created.After(list[j].Created)
		})
		now := time.Now()
		out := make([]localTaskView, 0, len(list))
		for _, b := range list {
			out = append(out, b.snapshot(now))
		}
		return map[string]any{"tasks": out}, nil
	case "control":
		if req.ID == "" || len(req.ID) > 64 {
			q.mu.Unlock()
			return nil, errors.New("缺少任务 ID。")
		}
		switch req.Action {
		case "pause", "resume", "retry", "cancel", "dismiss":
		default:
			q.mu.Unlock()
			return nil, errors.New("不支持的任务控制操作。")
		}
		b := q.batches[req.ID]
		q.mu.Unlock()
		if b == nil {
			return nil, errors.New("任务不存在或已清理。")
		}
		return q.control(b, req.Action, key)
	default:
		q.mu.Unlock()
		return nil, errors.New("本机任务仅支持 tasks 和 control 操作。")
	}
}

func (q *localQueue) control(b *localBatch, action string, key localPairKey) (any, error) {
	b.mu.Lock()
	if action != "dismiss" && b.State != "done" && b.State != "canceled" && !sameLocalPair(b.Key, key) {
		b.mu.Unlock()
		return nil, errors.New("配对已变更，原配对任务不可继续操作。")
	}
	startAfter := false
	switch action {
	case "pause":
		switch b.State {
		case "queued", "running", "waiting", "verifying":
			if b.pauseReq {
				break
			}
			b.pauseReq = true
			b.Message = "正在暂停，已保存字节可断点续传…"
			if b.cancel != nil {
				b.cancel()
			}
			if !b.running {
				b.State = "paused"
				b.pauseReq = false
				b.Message = "已暂停，已保存字节可断点续传。"
			}
		default:
			b.mu.Unlock()
			return nil, errors.New("当前状态的任务不能暂停。")
		}
	case "resume":
		switch b.State {
		case "paused", "waiting", "queued":
			if !sameLocalPair(b.Key, key) {
				b.mu.Unlock()
				return nil, errors.New("配对已变更，请重新提交下载。")
			}
			if _, derr := q.validateLocalDestination(b.DestRoot); derr != nil {
				if errors.Is(derr, errDestOffline) {
					b.State = "paused"
					b.Message = errDestOffline.Error()
					b.mu.Unlock()
					return nil, errDestOffline
				}
				b.mu.Unlock()
				return nil, derr
			}
			b.pauseReq = false
			b.canceled = false
			b.Message = ""
			b.State = "queued"
			startAfter = !b.running
		default:
			b.mu.Unlock()
			return nil, errors.New("当前状态的任务无需继续。")
		}
	case "retry":
		if b.State != "failed" && b.State != "canceled" {
			b.mu.Unlock()
			return nil, errors.New("仅失败或已取消的任务可以重试。")
		}
		if !sameLocalPair(b.Key, key) {
			b.mu.Unlock()
			return nil, errors.New("配对已变更，请重新提交下载。")
		}
		// Never blindly retry a source-change failure with stale metadata or
		// partial bytes; partial old-version bytes must never be mixed with new.
		if strings.Contains(b.Message, errSourceChanged.Error()) {
			msg := errSourceChanged.Error()
			b.Message = msg
			b.mu.Unlock()
			return nil, errors.New(msg)
		}
		// validateLocalDestination never takes q.mu or b.mu so this is lock-safe.
		if _, derr := q.validateLocalDestination(b.DestRoot); derr != nil {
			if errors.Is(derr, errDestOffline) {
				b.State = "failed"
				b.Message = errDestOffline.Error()
				b.mu.Unlock()
				return nil, errDestOffline
			}
			b.mu.Unlock()
			return nil, derr
		}
		// Also verify every manifest Part path is currently safe (non-symlink,
		// contained) before restarting from existing partial bytes.
		for _, item := range b.Items {
			if item.Part != "" {
				if !validPartName(item.Part) {
					b.mu.Unlock()
					return nil, errors.New("暂存文件记录无效，请取消后重新选择下载。")
				}
				if _, perr := safeLocalJoin(b.DestRoot, item.LocalRel); perr != nil {
					b.mu.Unlock()
					return nil, perr
				}
			}
		}
		b.pauseReq = false
		b.canceled = false
		b.Message = ""
		b.State = "queued"
		startAfter = !b.running
	case "cancel":
		switch b.State {
		case "done":
			b.mu.Unlock()
			return map[string]any{"ok": true}, nil
		case "canceled":
		default:
			b.State = "canceled"
			b.canceled = true
			b.pauseReq = false
			b.Message = "已取消，正在清理未完成的临时文件。"
			if b.cancel != nil {
				b.cancel()
			}
			b.removeUnfinishedPartsAsync(q)
		}
	case "dismiss":
		switch b.State {
		case "done", "failed", "canceled":
		default:
			b.mu.Unlock()
			return nil, errors.New("请先取消任务再移除记录。")
		}
		if b.running {
			b.mu.Unlock()
			return nil, errors.New("任务正在清理中，请稍后再移除。")
		}
		b.removeUnfinishedPartsLocked()
		b.mu.Unlock()
		q.mu.Lock()
		delete(q.batches, b.ID)
		for i, id := range q.order {
			if id == b.ID {
				q.order = append(q.order[:i], q.order[i+1:]...)
				break
			}
		}
		q.persistLocked()
		q.mu.Unlock()
		return map[string]any{"ok": true}, nil
	}
	b.mu.Unlock()
	q.persistAsync()
	if startAfter {
		q.startBatch(b)
	}
	return map[string]any{"ok": true}, nil
}

func localKeyOf(s string) string {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.ToLower(s)
	}
	return s
}

// ---------- Batch runner ----------

func (q *localQueue) startBatch(b *localBatch) {
	q.mu.Lock()
	closed := q.closed
	q.mu.Unlock()
	b.mu.Lock()
	if closed || b.running || b.canceled || b.pauseReq || b.State != "queued" {
		b.mu.Unlock()
		return
	}
	b.running = true
	wait, cancel := context.WithCancel(q.workCtx)
	b.cancel = cancel
	b.mu.Unlock()
	go q.runBatch(b, wait, cancel)
}

func (q *localQueue) runBatch(b *localBatch, wait context.Context, cancel context.CancelFunc) {
	defer cancel()
	defer func() {
		b.mu.Lock()
		b.running = false
		b.cancel = nil
		if b.pauseReq && !b.canceled {
			b.State = "paused"
			b.pauseReq = false
		}
		if b.State == "paused" {
			b.messageIfEmptyLocked("已暂停。")
		}
		restart := b.State == "queued" && !b.canceled
		b.mu.Unlock()
		q.persistAsync()
		if restart {
			q.startBatch(b)
		}
	}()
	select {
	case q.sem <- struct{}{}:
		defer func() { <-q.sem }()
	case <-wait.Done():
		return
	}
	if wait.Err() != nil {
		return
	}

	b.reconcilePartsAll()
	if !b.Dir && b.remainingCount() == 0 {
		b.mu.Lock()
		if b.canceled {
			b.State = "canceled"
		} else {
			b.State = "done"
			b.Bytes = b.Total
			b.Message = ""
		}
		b.mu.Unlock()
		return
	}

	backoff := 1500 * time.Millisecond
	for attempt := 0; ; attempt++ {
		b.mu.Lock()
		if b.canceled || b.State == "canceled" {
			b.State = "canceled"
			b.mu.Unlock()
			go b.cleanupCancelled(q)
			return
		}
		if b.pauseReq || b.State == "paused" {
			b.State = "paused"
			b.Message = "已暂停，已保存字节可断点续传。"
			b.pauseReq = false
			b.mu.Unlock()
			return
		}
		ctx, cancel := context.WithCancel(q.workCtx)
		b.cancel = cancel
		b.mu.Unlock()

		if !sameLocalPair(q.keyFn(), b.Key) {
			b.mu.Lock()
			if !b.canceled {
				b.canceled = true
				b.State = "canceled"
				b.Message = "配对已变更或断开，任务已取消。"
			}
			b.mu.Unlock()
			cancel()
			go b.cleanupCancelled(q)
			return
		}
		if attempt == 0 {
			b.setStateUnlessStopped("running", "")
		} else {
			b.setStateUnlessStopped("waiting", "等待网络或设备恢复，将自动从断点续传…")
		}

		err := q.runTransferSession(ctx, b)
		cancel()

		b.mu.Lock()
		stoppedCanceled := b.canceled || b.State == "canceled"
		stoppedPaused := b.pauseReq || b.State == "paused"
		b.mu.Unlock()

		if stoppedCanceled {
			go b.cleanupCancelled(q)
			return
		}
		if stoppedPaused || errors.Is(err, errLocalPaused) {
			b.mu.Lock()
			if b.State != "canceled" {
				b.State = "paused"
				b.pauseReq = false
				b.Message = "已暂停，已保存字节可断点续传。"
			}
			b.mu.Unlock()
			q.persistAsync()
			return
		}
		if err == nil {
			b.mu.Lock()
			if b.State != "canceled" {
				b.Bytes = b.Total
				b.State = "done"
				b.Message = ""
			}
			b.mu.Unlock()
			q.persistAsync()
			return
		}
		if errors.Is(err, errSourceChanged) || errors.Is(err, errLocalFatal) || errors.Is(err, errSourceDenied) {
			b.mu.Lock()
			if b.State != "canceled" {
				b.State = "failed"
				b.Message = cleanLocalErrMessage(err)
			}
			b.mu.Unlock()
			q.persistAsync()
			return
		}
		// Transient network/source offline: persist progress and retry with backoff.
		b.mu.Lock()
		if b.State != "canceled" && b.State != "paused" && !b.pauseReq {
			b.State = "waiting"
			b.Message = "连接中断，将从已保存的 " + formatLocalBytes(b.Bytes) + " 处自动续传…"
		}
		b.mu.Unlock()
		q.persistAsync()

		timer := time.NewTimer(backoff)
		stopped := false
		for !stopped {
			select {
			case <-q.workCtx.Done():
				timer.Stop()
				return
			case <-time.After(250 * time.Millisecond):
				b.mu.Lock()
				stop := b.canceled || b.pauseReq
				b.mu.Unlock()
				if stop {
					timer.Stop()
					stopped = true
				}
			case <-timer.C:
				stopped = true
			}
		}
		if backoff < 15*time.Second {
			backoff = time.Duration(float64(backoff) * 1.6)
		}
	}
}

func cleanLocalErrMessage(err error) string {
	return strings.TrimPrefix(err.Error(), errLocalFatal.Error()+": ")
}

func (b *localBatch) setStateUnlessStopped(state, msg string) {
	b.mu.Lock()
	if b.State != "canceled" && !b.canceled && b.State != "paused" {
		b.State = state
		b.Message = msg
	}
	b.mu.Unlock()
}

func (b *localBatch) reconcilePartsAll() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.reconcilePartsLocked()
}

func (b *localBatch) reconcilePartsLocked() {
	if b.Done == nil {
		b.Done = map[string]bool{}
	}
	if b.parts == nil {
		b.parts = map[string]int64{}
	}
	for i := range b.Items {
		it := &b.Items[i]
		if b.Done[it.LocalRel] {
			ok := false
			if full, err := safeLocalJoin(b.DestRoot, it.LocalRel); err == nil {
				if st, lerr := os.Lstat(full); lerr == nil && st.Mode().IsRegular() && st.Size() == it.Size {
					ok = true
				}
			}
			if ok {
				if it.Part != "" {
					b.removePartFile(it.LocalRel, it.Part)
					it.Part = ""
				}
				b.parts[it.LocalRel] = 0
				continue
			}
			delete(b.Done, it.LocalRel)
		}
		// Only adopt a part whose exact basename is in the manifest and passes
		// the strict regex and non-symlink regular-file check.
		sz := int64(0)
		if validPartName(it.Part) {
			partPath := b.partFilePath(it.LocalRel, it.Part)
			if partPath != "" {
				if st, lerr := os.Lstat(partPath); lerr == nil && st.Mode().IsRegular() &&
					st.Mode()&fs.ModeSymlink == 0 && st.Size() >= 0 && st.Size() <= it.Size {
					sz = st.Size()
				}
			}
		}
		if sz == 0 && it.Part != "" {
			// Invalid or unusable part recorded: drop reference without touching disk.
			it.Part = ""
		}
		b.parts[it.LocalRel] = sz
	}
	b.recomputeBytesLocked()
}

func (b *localBatch) recomputeBytesLocked() {
	var sum int64
	for _, it := range b.Items {
		if b.Done[it.LocalRel] {
			sum += it.Size
		} else if b.parts != nil {
			sum += b.parts[it.LocalRel]
		}
	}
	if sum > b.Total && b.Total >= 0 {
		sum = b.Total
	}
	b.Bytes = sum
}

func (b *localBatch) remainingCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := 0
	for _, it := range b.Items {
		if !b.Done[it.LocalRel] {
			n++
		}
	}
	return n
}

func (q *localQueue) runTransferSession(ctx context.Context, b *localBatch) error {
	if _, err := q.validateLocalDestination(b.DestRoot); err != nil {
		return fatalLocal(err.Error())
	}
	openCtx, openCancel := context.WithTimeout(ctx, 15*time.Second)
	client, err := q.openExplorer(openCtx, b.Key)
	openCancel()
	if err != nil {
		if errors.Is(err, errSourceDenied) {
			return err
		}
		if errors.Is(err, diErrUnpairedSentinel()) {
			return errSourceDenied
		}
		return errNetTemporary
	}
	defer client.Close()

	closeOnCancel := context.AfterFunc(ctx, func() { _ = client.Close() })
	defer closeOnCancel()
	if b.Dir {
		if err := q.prepareFolder(ctx, b, client); err != nil {
			return err
		}
	}
	b.setStateUnlessStopped("running", "")
	for idx, it := range b.Items {
		if err := ctx.Err(); err != nil {
			return err
		}
		b.mu.Lock()
		done := b.Done[it.LocalRel]
		b.mu.Unlock()
		if done {
			continue
		}
		if err := q.transferFile(ctx, b, client, idx, it); err != nil {
			return err
		}
		q.persistAsync()
	}
	return nil
}

var partNameRe = regexp.MustCompile(`^\.islet-part-[0-9a-f]{16}\.part$`)

func validPartName(name string) bool {
	return partNameRe.MatchString(name)
}

// partFilePath returns a staging path in the SAME directory as the final
// target (required by di.PublishDownload atomic no-replace), with a basename
// strictly matching ^\.islet-part-[0-9a-f]{16}\.part$.
func (b *localBatch) partFilePath(localRel, partName string) string {
	dirFull, err := safeLocalJoin(b.DestRoot, localRel)
	if err != nil {
		return ""
	}
	parent := filepath.Dir(dirFull)
	if validPartName(partName) {
		return filepath.Join(parent, partName)
	}
	return ""
}

// createPartFile creates an unpredictable O_EXCL temp part file next to the
// target via os.OpenFile (never follows or overwrites any pre-existing name).
func (b *localBatch) createPartFile(localRel string) (*os.File, string, error) {
	full, err := safeLocalJoin(b.DestRoot, localRel)
	if err != nil {
		return nil, "", err
	}
	if err := b.ensureLocalDir(localRel); err != nil {
		return nil, "", err
	}
	parent := filepath.Dir(full)
	for attempt := 0; attempt < 32; attempt++ {
		name := fmt.Sprintf(".islet-part-%016x.part", uint64(randomUint64()))
		path := filepath.Join(parent, name)
		f, oerr := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if oerr == nil {
			return f, name, nil
		}
	}
	return nil, "", errors.New("无法在本机创建独占暂存文件，请重试。")
}

func randomUint64() uint64 {
	var b [8]byte
	if _, err := rand.Read(b[:]); err == nil {
		return uint64(b[0])<<56 | uint64(b[1])<<48 | uint64(b[2])<<40 | uint64(b[3])<<32 |
			uint64(b[4])<<24 | uint64(b[5])<<16 | uint64(b[6])<<8 | uint64(b[7])
	}
	return uint64(time.Now().UnixNano())
}

// openExistingPart opens a persisted part only after verifying basename
// format, containment in target parent dir, non-symlink regular file, and
// opening with platform no-follow semantics.
func (b *localBatch) openExistingPart(localRel, partName string, maxSize int64) (*os.File, string, error) {
	partPath := b.partFilePath(localRel, partName)
	if partPath == "" {
		return nil, "", errors.New("暂存文件名无效。")
	}
	// Ensure parent dirs are real directories with no symlink components.
	if _, err := safeLocalJoin(b.DestRoot, localRel); err != nil {
		return nil, "", err
	}
	pf, err := openNoFollow(partPath)
	if err != nil {
		return nil, "", err
	}
	st, serr := pf.Stat()
	if serr != nil || !st.Mode().IsRegular() || st.Mode()&fs.ModeSymlink != 0 || st.Size() > maxSize {
		pf.Close()
		return nil, "", errors.New("暂存文件状态异常。")
	}
	return pf, partPath, nil
}

func (b *localBatch) removePartFile(localRel, partName string) {
	partPath := b.partFilePath(localRel, partName)
	if partPath == "" {
		return
	}
	if st, err := os.Lstat(partPath); err == nil && st.Mode().IsRegular() && st.Mode()&fs.ModeSymlink == 0 {
		_ = os.Remove(partPath)
	}
}

func (b *localBatch) removeUnfinishedPartsLocked() {
	for i := range b.Items {
		it := &b.Items[i]
		if !b.Done[it.LocalRel] {
			if it.Part != "" {
				b.removePartFile(it.LocalRel, it.Part)
				it.Part = ""
			}
			if b.parts != nil {
				b.parts[it.LocalRel] = 0
			}
		}
	}
	b.recomputeBytesLocked()
}

func (b *localBatch) removeUnfinishedPartsAsync(q *localQueue) {
	go b.cleanupCancelled(q)
}

func (b *localBatch) cleanupCancelled(q *localQueue) {
	for i := 0; i < 100; i++ {
		b.mu.Lock()
		running := b.running
		b.mu.Unlock()
		if !running {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	// Before touching ANY part file or directory on disk, confirm the batch's
	// original destination root is currently a real, non-symlink, valid folder.
	// If the external volume is unmounted (or replaced by a symlink), never
	// delete paths under that path on the local system disk.
	if _, derr := q.validateLocalDestination(b.DestRoot); derr != nil {
		b.mu.Lock()
		if b.State == "canceled" || b.canceled {
			b.Message = "已取消（保存目录当前不可用，未删除本机路径）。"
		}
		b.mu.Unlock()
		q.persistAsync()
		return
	}
	b.mu.Lock()
	if b.State != "canceled" && !b.canceled {
		b.mu.Unlock()
		return
	}
	b.removeUnfinishedPartsLocked()
	dirs := append([]string(nil), b.dirs...)
	b.dirs = nil
	b.Message = "已取消，临时文件已清理（已完成的文件保留）。"
	b.mu.Unlock()

	sort.Slice(dirs, func(i, j int) bool { return len(dirs[i]) > len(dirs[j]) })
	for _, d := range dirs {
		full, err := safeLocalJoin(b.DestRoot, d)
		if err != nil {
			continue
		}
		if st, e := os.Lstat(full); e == nil && st.IsDir() && st.Mode()&fs.ModeSymlink == 0 {
			_ = os.Remove(full)
		}
	}
	q.persistAsync()
}

// A size and a seconds-resolution modification time are not a version.
// Reopen by path after a resume and compare the *whole* staged file, including
// the saved prefix. A stale part must never produce a successful mixed file.
func verifyResumedDownload(ctx context.Context, client queueExplorer, remote string, part *os.File, size int64, buf []byte, idle *time.Timer) error {
	fresh, err := client.Open(remote)
	if err != nil {
		if isPermissionOrNotFound(err) {
			return errSourceDenied
		}
		return errNetTemporary
	}
	defer fresh.Close()
	staged := make([]byte, len(buf))
	for off := int64(0); off < size; {
		if err := ctx.Err(); err != nil {
			return err
		}
		want := min(int64(len(buf)), size-off)
		n, err := fresh.ReadAt(buf[:want], off)
		if err != nil && !errors.Is(err, io.EOF) {
			return errNetTemporary
		}
		if int64(n) != want {
			return errSourceChanged
		}
		idle.Reset(40 * time.Second)
		if _, err := part.ReadAt(staged[:want], off); err != nil {
			return fatalLocal("无法校验本机暂存文件，请检查磁盘。")
		}
		if !bytes.Equal(staged[:want], buf[:want]) {
			return errSourceChanged
		}
		off += want
	}
	return ctx.Err()
}

func (q *localQueue) transferFile(ctx context.Context, b *localBatch, client queueExplorer, idx int, it localFileSpec) error {
	// Re-validate destination right before any local write so an unmounted
	// external volume never gets silently recreated on the system drive.
	if _, derr := q.validateLocalDestination(b.DestRoot); derr != nil {
		if errors.Is(derr, errDestOffline) {
			return fatalLocal(errDestOffline.Error())
		}
		return fatalLocal(derr.Error())
	}
	destFull, err := safeLocalJoin(b.DestRoot, it.LocalRel)
	if err != nil {
		return fatalLocal(err.Error())
	}
	// Never overwrite an existing local file: pick a fresh "(n)" name if taken.
	if _, lerr := os.Lstat(destFull); lerr == nil {
		b.mu.Lock()
		reserved := map[string]bool{}
		for _, other := range b.Items {
			if other.LocalRel != it.LocalRel {
				reserved[localKeyOf(other.LocalRel)] = true
			}
		}
		fresh, uerr := uniqueLocalRel(b.DestRoot, it.LocalRel, reserved, false)
		if uerr != nil {
			b.mu.Unlock()
			return fatalLocal(uerr.Error())
		}
		oldRel := it.LocalRel
		b.Items[idx].LocalRel = fresh
		if b.parts != nil {
			b.parts[fresh] = b.parts[oldRel]
			delete(b.parts, oldRel)
		}
		b.mu.Unlock()
		it.LocalRel = fresh
		destFull, err = safeLocalJoin(b.DestRoot, it.LocalRel)
		if err != nil {
			return fatalLocal(err.Error())
		}
		// LocalRel changed: persist the new target name synchronously so a crash
		// cannot orphan the existing partial file under the old manifest entry.
		q.persistSyncNow()
	} else if !os.IsNotExist(lerr) {
		return errors.New("无法检查本机目标状态，稍后重试。")
	}

	remoteFull := sourceRemoteFull(b.Source, it)
	f, err := client.Open(remoteFull)
	if err != nil {
		if isPermissionOrNotFound(err) {
			return fatalLocal("无法读取远端文件，可能已被删除、移动或撤销了访问权限。")
		}
		return errNetTemporary
	}
	defer f.Close()

	matchSource := func() bool {
		st, serr := f.Stat()
		if serr != nil || !st.Mode().IsRegular() || st.Size() != it.Size {
			return false
		}
		if it.Modified != 0 && st.ModTime().Unix() != it.Modified {
			return false
		}
		if lst, lerr := client.Lstat(remoteFull); lerr != nil || lst.Size() != it.Size ||
			(it.Modified != 0 && lst.ModTime().Unix() != it.Modified) {
			return false
		}
		return true
	}
	if !matchSource() {
		if _, lerr := client.Lstat(remoteFull); lerr != nil && !isPermissionOrNotFound(lerr) {
			return errNetTemporary
		}
		b.mu.Lock()
		oldPart := it.Part
		it.Part = ""
		b.Items[idx].Part = ""
		b.parts[it.LocalRel] = 0
		b.recomputeBytesLocked()
		b.mu.Unlock()
		b.removePartFile(it.LocalRel, oldPart)
		q.persistSyncNow()
		return errSourceChanged
	}

	if err := b.ensureLocalDir(it.LocalRel); err != nil {
		return fatalLocal(err.Error())
	}

	// Acquire part file: resume existing manifest-recorded part if present & safe;
	// otherwise create a brand-new unpredictable O_EXCL part.
	partName := it.Part
	var pf *os.File
	var partPath string
	if partName != "" && validPartName(partName) {
		pf, partPath, err = b.openExistingPart(it.LocalRel, partName, it.Size)
	}
	if pf == nil || err != nil {
		pf, partName, err = b.createPartFile(it.LocalRel)
		if err != nil {
			return fatalLocal(err.Error())
		}
	}
	partPath = b.partFilePath(it.LocalRel, partName)
	it.Part = partName
	b.mu.Lock()
	alreadyRecorded := b.Items[idx].Part == partName
	b.Items[idx].Part = partName
	b.mu.Unlock()
	if !alreadyRecorded {
		// Persist the new staging filename synchronously before writing bytes
		// so a crash mid-file can always resume from this exact part file.
		q.persistSyncNow()
	}
	defer pf.Close()

	st, serr := pf.Stat()
	if serr != nil || !st.Mode().IsRegular() {
		return fatalLocal("暂存文件状态异常。")
	}
	existing := st.Size()
	if existing > it.Size {
		if err := pf.Truncate(0); err != nil {
			return fatalLocal("无法重置暂存文件。")
		}
		existing = 0
	}
	if _, err := pf.Seek(existing, io.SeekStart); err != nil {
		return errors.New("暂存文件定位失败，稍后重试。")
	}
	b.mu.Lock()
	b.Bytes += existing - b.parts[it.LocalRel]
	b.parts[it.LocalRel] = existing
	b.rate.record(time.Now(), b.Bytes)
	b.mu.Unlock()

	idle := time.AfterFunc(40*time.Second, func() { _ = client.Close() })
	defer idle.Stop()

	buf := make([]byte, localChunkSize)
	received := existing
	lastSync := time.Now()
	for received < it.Size {
		if err := ctx.Err(); err != nil {
			_ = pf.Sync()
			return err
		}
		want := int64(len(buf))
		if rem := it.Size - received; rem < want {
			want = rem
		}
		n, rerr := f.ReadAt(buf[:want], received)
		if n > 0 {
			wn, werr := pf.WriteAt(buf[:n], received)
			if werr != nil || wn != n {
				return fatalLocal("写入本机失败，请检查磁盘剩余空间。")
			}
			received += int64(n)
			idle.Reset(40 * time.Second)
			b.mu.Lock()
			b.Bytes += received - b.parts[it.LocalRel]
			b.parts[it.LocalRel] = received
			b.rate.record(time.Now(), b.Bytes)
			b.mu.Unlock()
			if time.Since(lastSync) >= 5*time.Second {
				_ = pf.Sync()
				lastSync = time.Now()
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) && received >= it.Size {
				break
			}
			_ = pf.Sync()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return errNetTemporary
		}
		if n == 0 {
			_ = pf.Sync()
			return errNetTemporary
		}
	}
	var verifyErr error
	if existing > 0 {
		b.setStateUnlessStopped("running", "正在校验续传文件…")
		verifyErr = verifyResumedDownload(ctx, client, remoteFull, pf, it.Size, buf, idle)
		b.setStateUnlessStopped("running", "")
		if verifyErr != nil && !errors.Is(verifyErr, errSourceChanged) {
			_ = pf.Sync()
			return verifyErr
		}
	}
	idle.Stop()
	if verifyErr != nil || !matchSource() {
		if verifyErr == nil {
			if _, lerr := client.Lstat(remoteFull); lerr != nil && !isPermissionOrNotFound(lerr) {
				_ = pf.Sync()
				return errNetTemporary
			}
		}
		_ = pf.Close()
		if now, statErr := os.Lstat(partPath); statErr == nil && now.Mode().IsRegular() && os.SameFile(st, now) {
			_ = os.Remove(partPath)
		}
		b.mu.Lock()
		b.Items[idx].Part = ""
		b.parts[it.LocalRel] = 0
		b.recomputeBytesLocked()
		b.mu.Unlock()
		q.persistSyncNow()
		return errSourceChanged
	}
	if ctx.Err() != nil {
		_ = pf.Sync()
		return ctx.Err()
	}
	if err := pf.Sync(); err != nil {
		return fatalLocal("写入同步失败，请检查磁盘状态。")
	}
	if err := pf.Close(); err != nil {
		return fatalLocal("关闭临时文件失败。")
	}

	b.mu.Lock()
	if b.canceled || b.pauseReq || b.State == "canceled" || b.State == "paused" {
		b.mu.Unlock()
		return errLocalPaused
	}
	b.mu.Unlock()

	if _, err := safeLocalJoin(b.DestRoot, it.LocalRel); err != nil {
		return fatalLocal(err.Error())
	}
	// Only publish the exact regular file we wrote and verified.
	if now, lerr := os.Lstat(partPath); lerr != nil || !now.Mode().IsRegular() || now.Size() != it.Size || !os.SameFile(st, now) {
		return fatalLocal("暂存文件在发布前被替换。")
	}
	if !sameLocalPair(q.keyFn(), b.Key) {
		return errSourceDenied
	}
	// Commit and user cancellation share a short critical section.
	b.mu.Lock()
	if b.canceled || b.pauseReq || b.State == "canceled" || b.State == "paused" || ctx.Err() != nil {
		b.mu.Unlock()
		return errLocalPaused
	}
	err = q.publishLocal(partPath, destFull)
	if err != nil {
		b.mu.Unlock()
		if _, lerr := os.Lstat(destFull); lerr == nil {
			// Keep partial bytes with their part file; just rename LocalRel target on retry.
			b.mu.Lock()
			reserved := map[string]bool{}
			for _, other := range b.Items {
				reserved[localKeyOf(other.LocalRel)] = true
			}
			fresh, uerr := uniqueLocalRel(b.DestRoot, it.LocalRel, reserved, false)
			renamed := false
			if uerr == nil {
				if it.LocalRel != fresh {
					b.Items[idx].LocalRel = fresh
					renamed = true
				}
			}
			b.mu.Unlock()
			if renamed {
				q.persistSyncNow()
			}
			return fatalLocal("目标文件已被同名文件占用，请确认目标目录后重试或重新选择下载。")
		}
		return fatalLocal("无法完成保存，请检查目录权限。")
	}
	b.Done[it.LocalRel] = true
	b.Items[idx].Part = ""
	b.Bytes += it.Size - b.parts[it.LocalRel]
	b.parts[it.LocalRel] = 0
	b.rate.record(time.Now(), b.Bytes)
	b.mu.Unlock()
	return nil
}

func isPermissionOrNotFound(err error) bool {
	var se *sftp.StatusError
	if errors.As(err, &se) {
		return se.Code == 3 || se.Code == 2 // SSH_FX_PERMISSION_DENIED, SSH_FX_NO_SUCH_FILE
	}
	return errors.Is(err, os.ErrPermission) || errors.Is(err, os.ErrNotExist)
}

func sourceRemoteFull(source string, it localFileSpec) string {
	_, rootRemote, err := remoteExplorerPath(source)
	if err != nil {
		return source
	}
	if it.RemoteRel == "" {
		return rootRemote
	}
	return path.Join(rootRemote, it.RemoteRel)
}

func (b *localBatch) ensureLocalDir(localRel string) error {
	relDir := path.Dir(localRel)
	if relDir == "." || relDir == "/" || relDir == "" {
		return nil
	}
	// Only directories created here belong to the task. Cancellation may
	// never remove a pre-existing empty user folder.
	cur := b.DestRoot
	for _, part := range strings.Split(relDir, "/") {
		if !downloadPart(part, true) {
			return errors.New("子目录名称不安全。")
		}
		cur = filepath.Join(cur, part)
		st, err := os.Lstat(cur)
		if os.IsNotExist(err) {
			if mkErr := os.Mkdir(cur, 0755); mkErr == nil {
				rel, _ := filepath.Rel(b.DestRoot, cur)
				b.mu.Lock()
				b.dirs = append(b.dirs, filepath.ToSlash(rel))
				b.mu.Unlock()
				continue
			} else if !os.IsExist(mkErr) {
				return errors.New("无法创建本地子目录。")
			}
			st, err = os.Lstat(cur)
		}
		if err != nil || st.Mode()&fs.ModeSymlink != 0 || !st.IsDir() {
			return errors.New("本地子目录不可用或包含符号链接。")
		}
	}
	return nil
}

func formatLocalBytes(n int64) string {
	const u = 1024
	if n < u {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(u), 0
	for m := n / u; m >= u; m /= u {
		div *= u
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(n)/float64(div), "KMGTPE"[exp])
}

func (q *localQueue) publishLocal(temp, dest string) error {
	if q.publishFn == nil {
		return errors.New("本地下载发布函数未初始化。")
	}
	return q.publishFn(temp, dest)
}

var errUnpairedLocal = errors.New("local-unpaired")

func diErrUnpairedSentinel() error { return errUnpairedLocal }

func (q *localQueue) openExplorer(ctx context.Context, key localPairKey) (queueExplorer, error) {
	if q.openFn == nil {
		return nil, errors.New("本地下载通道未初始化。")
	}
	return q.openFn(ctx, key)
}
