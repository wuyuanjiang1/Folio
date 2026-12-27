package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"isletdrive.local/core/internal/httpui"
	"isletdrive.local/core/internal/identity"
	"isletdrive.local/core/pkg/deviceindex"
)

const (
	defaultListen = "127.0.0.1:16212"
	defaultLink   = "127.0.0.1:16213"
	exitOK        = 0
	exitErr       = 1
	exitUsage     = 2
)

func main() {
	os.Exit(runCLI(os.Args[1:]))
}

func runCLI(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "islet: 缺少命令")
		usageMain(os.Stderr)
		return exitUsage
	}
	switch args[0] {
	case "help", "-h", "--help", "-help":
		usageMain(os.Stdout)
		return exitOK
	case "init":
		return runInit(args[1:])
	case "serve":
		return runServe(args[1:])
	case "users":
		return runUsers(args[1:])
	default:
		fmt.Fprintf(os.Stderr, "islet: 未知命令 %q\n\n", args[0])
		usageMain(os.Stderr)
		return exitUsage
	}
}

func usageMain(w io.Writer) {
	fmt.Fprint(w, `islet - Folio 书匣 聚合中心

用法:
  islet init -data <私有目录> -admin <管理员名>
  islet serve -data <私有目录> [-listen 127.0.0.1:16212] [-link 127.0.0.1:16213] [-devices <设备清单路径>] [-nas-socket <本机unix路径>]
  islet users -data <私有目录>
  islet help

命令:
  init    初始化私有数据目录、SQLite 账号库与设备清单；密码只从标准输入读取一行
  serve   启动聚合中心 HTTP 服务
  users   列出账号角色与禁用状态（不显示任何密码信息）

退出码: 0 成功，1 运行或校验失败，2 用法错误
`)
}

func usageInit(w io.Writer) {
	fmt.Fprint(w, `用法: islet init -data <私有目录> -admin <管理员名>

创建 0700 私有数据目录，保存 0600 的 accounts.db 与 devices.json。
管理员密码只从标准输入读取一行，不回显也不写入任何配置文件。
`)
}

func usageServe(w io.Writer) {
	fmt.Fprint(w, `用法: islet serve -data <私有目录> [-listen 127.0.0.1:16212] [-link 127.0.0.1:16213] [-devices <设备清单路径>] [-nas-socket <本机unix路径>]

启动聚合中心 HTTP 服务；路径与设备清单配置必须合法。
`)
}

func usageUsers(w io.Writer) {
	fmt.Fprint(w, `用法: islet users -data <私有目录>

列出账号角色与禁用状态，不输出任何密码信息。
`)
}

func newFlagSet(name string) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}
	return fs
}

func failf(format string, args ...any) int {
	fmt.Fprintf(os.Stderr, "islet: %s\n", fmt.Sprintf(format, args...))
	return exitErr
}

func usageErr(msg string) int {
	fmt.Fprintf(os.Stderr, "islet: %s\n运行 islet help 查看用法。\n", msg)
	return exitUsage
}

func cleanAbsPath(p string) (string, error) {
	if p == "" || strings.IndexByte(p, 0) >= 0 {
		return "", errors.New("路径为空或包含非法字符")
	}
	if !filepath.IsAbs(p) {
		return "", errors.New("路径必须是绝对路径")
	}
	split := func(r rune) bool {
		return r == '/' || (runtime.GOOS == "windows" && r == '\\')
	}
	for _, part := range strings.FieldsFunc(p, split) {
		if part == "." || part == ".." {
			return "", errors.New("路径不能包含 . 或 .. 段")
		}
	}
	return filepath.Clean(p), nil
}

func validateAddr(addr string) error {
	if addr == "" {
		return errors.New("地址为空")
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if strings.ContainsAny(host, " \t\r\n") {
		return errors.New("主机地址包含空白字符")
	}
	if port == "" {
		return errors.New("缺少端口")
	}
	n, err := strconv.Atoi(port)
	if err != nil {
		return errors.New("端口必须为数字")
	}
	if n < 0 || n > 65535 {
		return errors.New("端口超出范围")
	}
	return nil
}

func readPasswordLine() (string, error) {
	r := bufio.NewReader(os.Stdin)
	line, err := r.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	line = strings.TrimSuffix(line, "\n")
	line = strings.TrimSuffix(line, "\r")
	return line, nil
}

type initConfig struct {
	Cache           string `json:"Cache"`
	IntervalSeconds int    `json:"IntervalSeconds"`
	Devices         []any  `json:"Devices"`
}

func writeDevicesFile(path, cache string) (bool, error) {
	cfg := initConfig{
		Cache:           cache,
		IntervalSeconds: 300,
		Devices:         []any{},
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		return false, err
	}
	data = append(data, '\n')

	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false, err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return true, err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return true, err
	}
	if err := f.Close(); err != nil {
		return true, err
	}
	if err := os.Chmod(path, 0600); err != nil {
		return true, err
	}
	return true, nil
}

func runInit(args []string) int {
	fs := newFlagSet("init")
	data := fs.String("data", "", "")
	admin := fs.String("admin", "", "")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			usageInit(os.Stdout)
			return exitOK
		}
		return usageErr("init 参数错误: " + err.Error())
	}
	if fs.NArg() != 0 {
		return usageErr("init 不接受额外参数")
	}
	if *data == "" {
		return usageErr("init 必须指定 -data")
	}
	if strings.TrimSpace(*admin) == "" {
		return usageErr("init 必须指定非空的 -admin")
	}
	if strings.ContainsAny(*admin, "\x00\r\n") {
		return usageErr("-admin 包含非法字符")
	}

	dataDir, err := cleanAbsPath(*data)
	if err != nil {
		return failf("-data 无效: %v", err)
	}

	info, statErr := os.Lstat(dataDir)
	existed := statErr == nil
	if statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return failf("数据目录不能是符号链接: %s", dataDir)
		}
		if !info.IsDir() {
			return failf("数据路径不是目录: %s", dataDir)
		}
		entries, err := os.ReadDir(dataDir)
		if err != nil {
			return failf("读取数据目录失败: %v", err)
		}
		if len(entries) != 0 {
			return failf("数据目录已有内容，拒绝重复初始化: %s", dataDir)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return failf("检查数据目录失败: %v", statErr)
	}

	password, err := readPasswordLine()
	if err != nil {
		return failf("读取密码失败: %v", err)
	}
	if password == "" {
		return failf("密码不能为空")
	}

	createdDir := false
	if !existed {
		if err := os.Mkdir(dataDir, 0700); err != nil {
			if !errors.Is(err, os.ErrExist) {
				return failf("创建数据目录失败: %v", err)
			}
			info, err := os.Lstat(dataDir)
			if err != nil {
				return failf("检查数据目录失败: %v", err)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return failf("数据目录不能是符号链接: %s", dataDir)
			}
			if !info.IsDir() {
				return failf("数据路径不是目录: %s", dataDir)
			}
		} else {
			createdDir = true
		}
	}

	lockPath := filepath.Join(dataDir, ".init.lock")
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		if createdDir {
			_ = os.Remove(dataDir)
		}
		return failf("获取初始化锁失败: %v", err)
	}
	releaseLock := func() {
		if lockFile != nil {
			_ = lockFile.Close()
			lockFile = nil
			_ = os.Remove(lockPath)
		}
	}

	devicesPath := filepath.Join(dataDir, "devices.json")
	accountsPath := filepath.Join(dataDir, "accounts.db")
	sidecars := []string{
		accountsPath + "-journal",
		accountsPath + "-wal",
		accountsPath + "-shm",
		accountsPath,
	}
	oldPerm := os.FileMode(0)
	modeChanged := false
	createdDevices := false
	createdAccounts := false
	cleanup := func() {
		if createdAccounts {
			for _, p := range sidecars {
				_ = os.Remove(p)
			}
		}
		if !createdDir && modeChanged {
			_ = os.Chmod(dataDir, oldPerm)
		}
		if createdDevices {
			_ = os.Remove(devicesPath)
		}
		releaseLock()
		if createdDir {
			_ = os.Remove(dataDir)
		}
	}

	info, err = os.Lstat(dataDir)
	if err != nil {
		cleanup()
		return failf("检查数据目录失败: %v", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		cleanup()
		return failf("数据目录在初始化期间发生变化: %s", dataDir)
	}
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		cleanup()
		return failf("读取数据目录失败: %v", err)
	}
	for _, entry := range entries {
		if entry.Name() != ".init.lock" {
			cleanup()
			return failf("数据目录已有内容，拒绝重复初始化: %s", dataDir)
		}
	}
	oldPerm = info.Mode().Perm()
	if err := os.Chmod(dataDir, 0700); err != nil {
		cleanup()
		return failf("设置数据目录权限失败: %v", err)
	}
	if !createdDir && oldPerm != 0700 {
		modeChanged = true
	}

	createdDevices, err = writeDevicesFile(devicesPath, filepath.Join(dataDir, "index"))
	if err != nil {
		cleanup()
		return failf("写入设备清单失败: %v", err)
	}

	accountFile, err := os.OpenFile(accountsPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		cleanup()
		return failf("创建账号库失败: %v", err)
	}
	createdAccounts = true
	if err := accountFile.Close(); err != nil {
		cleanup()
		return failf("创建账号库失败: %v", err)
	}
	store, err := identity.Open(accountsPath)
	if err != nil {
		cleanup()
		return failf("创建账号库失败: %v", err)
	}
	_, createErr := store.Create(*admin, password, true)
	closeErr := store.Close()
	if createErr != nil {
		cleanup()
		return failf("创建管理员失败: %v", createErr)
	}
	if closeErr != nil {
		cleanup()
		return failf("关闭账号库失败: %v", closeErr)
	}

	if fi, err := os.Stat(accountsPath); err != nil {
		cleanup()
		return failf("账号库未生成: %v", err)
	} else if !fi.Mode().IsRegular() {
		cleanup()
		return failf("账号库不是普通文件")
	}
	if err := os.Chmod(accountsPath, 0600); err != nil {
		cleanup()
		return failf("设置账号库权限失败: %v", err)
	}

	releaseLock()
	fmt.Printf("初始化完成，管理员: %s\n", *admin)
	return exitOK
}

type manifestDevice struct {
	Root string `json:"Root"`
}

type manifestConfig struct {
	Cache           string            `json:"Cache"`
	IntervalSeconds int               `json:"IntervalSeconds"`
	Devices         *[]manifestDevice `json:"Devices"`
}

func resolvePath(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	cur := filepath.Clean(abs)
	var suffix []string
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}
			return filepath.Clean(resolved), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs, nil
		}
		suffix = append(suffix, filepath.Base(cur))
		cur = parent
	}
}

func pathInside(child, root string) bool {
	if runtime.GOOS == "windows" {
		child = strings.ToLower(child)
		root = strings.ToLower(root)
	}
	rel, err := filepath.Rel(root, child)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return !filepath.IsAbs(rel)
}

func validateManifest(manifestPath, accountsPath string) error {
	fi, err := os.Stat(manifestPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("设备清单不存在: %s", manifestPath)
		}
		return fmt.Errorf("无法读取设备清单: %w", err)
	}
	if !fi.Mode().IsRegular() {
		return errors.New("设备清单必须是普通文件")
	}
	const maxManifestSize = 16 << 20
	if fi.Size() > maxManifestSize {
		return errors.New("设备清单过大")
	}

	f, err := os.Open(manifestPath)
	if err != nil {
		return fmt.Errorf("无法打开设备清单: %w", err)
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxManifestSize+1))
	if err != nil {
		return fmt.Errorf("读取设备清单失败: %w", err)
	}
	if len(data) > maxManifestSize {
		return errors.New("设备清单过大")
	}

	var cfg manifestConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return fmt.Errorf("设备清单 JSON 无效: %w", err)
	}
	if cfg.Cache == "" {
		return errors.New("设备清单缺少 Cache")
	}
	cachePath, err := cleanAbsPath(cfg.Cache)
	if err != nil {
		return fmt.Errorf("Cache 路径无效: %w", err)
	}
	if cfg.IntervalSeconds <= 0 {
		return errors.New("IntervalSeconds 必须为正整数")
	}
	if cfg.Devices == nil {
		return errors.New("设备清单缺少 Devices 数组")
	}

	roots := make([]string, 0, len(*cfg.Devices))
	for i, d := range *cfg.Devices {
		if d.Root == "" {
			return fmt.Errorf("Devices[%d] 缺少 Root", i)
		}
		rootPath, err := cleanAbsPath(d.Root)
		if err != nil {
			return fmt.Errorf("Devices[%d].Root 无效: %w", i, err)
		}
		canonicalRoot, err := resolvePath(rootPath)
		if err != nil {
			return fmt.Errorf("Devices[%d].Root 无法解析: %w", i, err)
		}
		roots = append(roots, canonicalRoot)
	}

	internals := []struct {
		name string
		path string
	}{
		{"账号库", accountsPath},
		{"索引目录", cachePath},
		{"设备清单", manifestPath},
	}
	for _, in := range internals {
		canonical, err := resolvePath(in.path)
		if err != nil {
			return fmt.Errorf("%s路径无法解析: %w", in.name, err)
		}
		raw := filepath.Clean(in.path)
		for _, root := range roots {
			if pathInside(canonical, root) || pathInside(raw, root) {
				return fmt.Errorf("%s不能位于设备共享根目录内", in.name)
			}
		}
	}
	return nil
}

func runServe(args []string) int {
	fs := newFlagSet("serve")
	data := fs.String("data", "", "")
	listen := fs.String("listen", defaultListen, "")
	link := fs.String("link", defaultLink, "")
	devices := fs.String("devices", "", "")
	nasSocket := fs.String("nas-socket", "", "")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			usageServe(os.Stdout)
			return exitOK
		}
		return usageErr("serve 参数错误: " + err.Error())
	}
	if fs.NArg() != 0 {
		return usageErr("serve 不接受额外参数")
	}
	if *data == "" {
		return usageErr("serve 必须指定 -data")
	}
	if err := validateAddr(*listen); err != nil {
		return usageErr("-listen 无效: " + err.Error())
	}
	if err := validateAddr(*link); err != nil {
		return usageErr("-link 无效: " + err.Error())
	}

	dataDir, err := cleanAbsPath(*data)
	if err != nil {
		return failf("-data 无效: %v", err)
	}

	manifestPath := filepath.Join(dataDir, "devices.json")
	if *devices != "" {
		p, err := cleanAbsPath(*devices)
		if err != nil {
			return failf("-devices 无效: %v", err)
		}
		manifestPath = p
	}

	socketPath := ""
	if *nasSocket != "" {
		p, err := cleanAbsPath(*nasSocket)
		if err != nil {
			return failf("-nas-socket 无效: %v", err)
		}
		socketPath = p
	}

	if fi, err := os.Stat(dataDir); err != nil {
		return failf("数据目录不可用: %v", err)
	} else if !fi.IsDir() {
		return failf("数据路径不是目录: %s", dataDir)
	}

	accountsPath := filepath.Join(dataDir, "accounts.db")
	if fi, err := os.Stat(accountsPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return failf("账号库未初始化: %s", accountsPath)
		}
		return failf("检查账号库失败: %v", err)
	} else if !fi.Mode().IsRegular() {
		return failf("账号库不是普通文件: %s", accountsPath)
	}

	if err := validateManifest(manifestPath, accountsPath); err != nil {
		return failf("设备清单配置错误: %v", err)
	}

	store, err := identity.Open(accountsPath)
	if err != nil {
		return failf("打开账号库失败: %v", err)
	}
	defer func() { _ = store.Close() }()

	users, err := store.List()
	if err != nil {
		return failf("读取账号失败: %v", err)
	}
	usableAdmin := false
	for _, u := range users {
		if u.Admin && !u.Disabled {
			usableAdmin = true
			break
		}
	}
	if !usableAdmin {
		return failf("账号库中没有可用的管理员")
	}

	if err := os.Setenv("CR_LINK_LISTEN", *link); err != nil {
		return failf("设置 CR_LINK_LISTEN 失败: %v", err)
	}
	if err := os.Setenv("CR_LOCAL_SOCKET", socketPath); err != nil {
		return failf("设置 CR_LOCAL_SOCKET 失败: %v", err)
	}

	cat, err := deviceindex.Load(manifestPath)
	if err != nil {
		return failf("加载设备清单失败: %v", err)
	}
	if cat == nil {
		return failf("加载设备清单失败: 目录为空")
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return failf("监听 %s 失败: %v", *listen, err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cat.Start(ctx)

	ui := &httpui.Server{Store: store, Cat: cat}
	handler := ui.Handler()
	defer ui.Close()
	if handler == nil {
		_ = ln.Close()
		return failf("HTTP 处理器不可用")
	}

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- srv.Serve(ln)
	}()

	fmt.Fprintf(os.Stderr, "islet serve 已启动，监听 %s\n", ln.Addr())

	select {
	case err := <-errCh:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return failf("HTTP 服务异常: %v", err)
		}
		return exitOK
	case <-ctx.Done():
		stop()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			_ = srv.Close()
			return failf("优雅关闭失败: %v", err)
		}
		if err := <-errCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return failf("HTTP 服务关闭异常: %v", err)
		}
		return exitOK
	}
}

func runUsers(args []string) int {
	fs := newFlagSet("users")
	data := fs.String("data", "", "")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			usageUsers(os.Stdout)
			return exitOK
		}
		return usageErr("users 参数错误: " + err.Error())
	}
	if fs.NArg() != 0 {
		return usageErr("users 不接受额外参数")
	}
	if *data == "" {
		return usageErr("users 必须指定 -data")
	}

	dataDir, err := cleanAbsPath(*data)
	if err != nil {
		return failf("-data 无效: %v", err)
	}
	accountsPath := filepath.Join(dataDir, "accounts.db")
	if fi, err := os.Stat(accountsPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return failf("账号库未初始化: %s", accountsPath)
		}
		return failf("检查账号库失败: %v", err)
	} else if !fi.Mode().IsRegular() {
		return failf("账号库不是普通文件: %s", accountsPath)
	}

	store, err := identity.Open(accountsPath)
	if err != nil {
		return failf("打开账号库失败: %v", err)
	}
	defer func() { _ = store.Close() }()

	users, err := store.List()
	if err != nil {
		return failf("读取账号失败: %v", err)
	}

	fmt.Fprintln(os.Stdout, "名称\t角色\t状态")
	for _, u := range users {
		role := "普通用户"
		if u.Admin {
			role = "管理员"
		}
		status := "启用"
		if u.Disabled {
			status = "禁用"
		}
		fmt.Fprintf(os.Stdout, "%s\t%s\t%s\n", u.Name, role, status)
	}
	return exitOK
}
