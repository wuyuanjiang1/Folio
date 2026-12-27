//go:build !without_winfsp

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/winfsp/cgofuse/fuse"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	di "isletdrive.local/windows/internal/link"
)

type driveStatus struct {
	Enabled, Paired, Installed       bool
	Letter, Mounted, Status, Message string
	Devices                          int
}
type driveController struct {
	pref   drivePreferences
	file   string
	mu     sync.Mutex
	status driveStatus
	cancel context.CancelFunc
	done   chan struct{}
}

func driverPath() string {
	k, e := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\WinFsp`, registry.QUERY_VALUE|registry.WOW64_32KEY)
	if e != nil {
		return ""
	}
	defer k.Close()
	base, _, err := k.GetStringValue("InstallDir")
	if err != nil || !filepath.IsAbs(base) {
		return ""
	}
	dll := filepath.Join(base, "bin", "winfsp-x64.dll")
	if st, err := os.Stat(dll); err != nil || !st.Mode().IsRegular() {
		return ""
	}
	return dll
}

var fspLibrary windows.Handle

func loadDriver() bool {
	if fspLibrary != 0 {
		return true
	}
	p := driverPath()
	if p == "" {
		return false
	}
	// Restrict the loader to the system-wide WinFsp installation.
	h, err := windows.LoadLibraryEx(p, 0, windows.LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR|windows.LOAD_LIBRARY_SEARCH_SYSTEM32)
	if err != nil {
		return false
	}
	fspLibrary = h
	return true
}
func newExplorer(dir string, link di.Link) explorerControl {
	x := &driveController{file: filepath.Join(dir, "explorer.json")}
	var p drivePreferences
	if data, e := os.ReadFile(x.file); e == nil && json.Unmarshal(data, &p) == nil && validLetter(p.Letter) && p.Device == link.ID && link.ID != "" {
		x.pref = p
	}
	x.start(link)
	return x
}
func chooseLetter(prefer string) string {
	bits, err := windows.GetLogicalDrives()
	if err != nil {
		return ""
	}
	choices := "WVRUTSQPONMLKJIHGFEDXYZ"
	if prefer != "" {
		choices = prefer
	}
	for _, letter := range choices {
		if bits&(1<<uint(letter-'A')) == 0 {
			return string(letter)
		}
	}
	return ""
}
func (x *driveController) save(p drivePreferences) error {
	b, err := json.Marshal(p)
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(x.file), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(x.file), ".explorer-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(f.Name(), x.file); err != nil {
		return err
	}
	x.pref = p
	return nil
}
func (x *driveController) view() driveStatus { x.mu.Lock(); defer x.mu.Unlock(); return x.status }
func (x *driveController) update(state, letter, message string, count int) {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.status.Status = state
	x.status.Mounted = letter
	x.status.Message = message
	x.status.Devices = count
}
func (x *driveController) run(r request, link di.Link) (any, error) {
	switch r.Op {
	case "explorerOpen":
		st := x.view()
		if st.Status != "mounted" || st.Mounted == "" || !validLetter(st.Mounted) {
			return nil, errors.New("设备盘尚未连接，请在资源管理器设置中检查授权。")
		}
		dir, _ := windows.GetWindowsDirectory()
		cmd := exec.Command(filepath.Join(dir, "explorer.exe"), st.Mounted+`:\`)
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		_ = cmd.Process.Release()
	case "explorerSet":
		if r.Enabled && link.ID == "" {
			return nil, errors.New("请先在「磁盘共享」中配对中心服务器。")
		}
		if !validLetter(r.Letter) {
			return nil, errors.New("请选择有效的盘符。")
		}
		if r.Enabled && r.Letter != "" && r.Letter != x.view().Mounted && chooseLetter(r.Letter) == "" {
			return nil, errors.New("这个盘符已被占用，请选择其他盘符或自动分配。")
		}
		if err := x.save(drivePreferences{link.ID, r.Letter, r.Enabled}); err != nil {
			return nil, errors.New("无法保存挂载设置。")
		}
		x.shutdown()
		x.start(link)
	case "explorerRetry":
		x.shutdown()
		x.start(link)
	}
	return x.view(), nil
}
func (x *driveController) rebind(l di.Link) {
	if x.pref.Device != l.ID {
		x.shutdown()
		x.pref = drivePreferences{}
		x.start(l)
	}
}
func (x *driveController) shutdown() {
	if x.cancel != nil {
		x.cancel()
		<-x.done
		x.cancel = nil
	}
}
func (x *driveController) start(link di.Link) {
	pref := x.pref
	enabled := pref.Enabled && pref.Device == link.ID && link.ID != ""
	x.mu.Lock()
	x.status = driveStatus{Enabled: enabled, Paired: link.ID != "", Installed: driverPath() != "", Letter: pref.Letter, Status: "disabled"}
	x.mu.Unlock()
	if !enabled {
		return
	}
	if !loadDriver() {
		x.update("missing", "", "请安装 WinFsp x64，安装完成后点击重新连接。", 0)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	x.cancel = cancel
	x.done = make(chan struct{})
	x.update("connecting", "", "", 0)
	go func() {
		defer close(x.done)
		for ctx.Err() == nil {
			delay := x.mount(ctx, link, pref.Letter)
			if ctx.Err() != nil {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}
		}
	}()
}
func (x *driveController) mount(ctx context.Context, link di.Link, preferred string) time.Duration {
	letter := chooseLetter(preferred)
	if letter == "" {
		x.update("busy", "", "盘符已被占用，请更换盘符。", 0)
		return 12 * time.Second
	}
	client, err := link.OpenExplorer(ctx)
	if err != nil {
		if errors.Is(err, di.ErrDenied) {
			x.update("denied", "", "请在网页「设备文件」中选中这台电脑，开启「浏览授权」。授权后会自动连接。", 0)
			return 12 * time.Second
		}
		x.update("offline", "", "暂时无法连接中心服务器，将自动重试。", 0)
		return 6 * time.Second
	}
	defer client.Close()
	stop := context.AfterFunc(ctx, func() { client.Close() })
	defer stop()
	d := newDeviceDrive(client)
	host := fuse.NewFileSystemHost(d)
	host.SetCapCaseInsensitive(true)
	host.SetCapReaddirPlus(true)
	end := make(chan struct{})
	go func() {
		defer close(end)
		defer func() { _ = recover() }()
		sum := sha256.Sum256([]byte(link.ID))
		prefix := fmt.Sprintf(`\IsletDrive-%x\Devices`, sum[:5])
		host.Mount(letter+":", []string{"-o", "ro,uid=-1,gid=-1,umask=077,volname=IsletDrive,FileSystemName=IsletDrive,FileInfoTimeout=1000", "--VolumePrefix=" + prefix})
	}()
	select {
	case <-end:
		x.update("error", "", "Windows 未能挂载设备盘，请检查 WinFsp 或更换盘符。", 0)
		return 12 * time.Second
	case <-d.ready:
	}
	connClosed := make(chan struct{})
	go func() { client.Wait(); close(connClosed) }()
	// Periodic metadata requests detect dead links and keep idle sessions alive.
	beat := time.NewTicker(15 * time.Second)
	defer beat.Stop()
	for {
		timeout := time.AfterFunc(12*time.Second, func() { client.Close() })
		nodes, e := client.ReadDir("/")
		timeout.Stop()
		if e != nil {
			break
		}
		x.update("mounted", letter, "", len(nodes))
		select {
		case <-ctx.Done():
		case <-end:
			x.update("offline", "", "设备盘已卸载，将自动重新连接。", 0)
			return 6 * time.Second
		case <-connClosed:
		case <-beat.C:
			continue
		}
		break
	}
	x.update("offline", "", "中心连接已断开，将自动重试。", 0)
	client.Close()
	select {
	case <-end:
	default:
		host.Unmount()
		<-end
	}
	return 3 * time.Second
}
