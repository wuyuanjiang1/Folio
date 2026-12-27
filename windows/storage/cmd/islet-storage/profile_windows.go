package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	profileName       = "IsletDrive"
	legacyProfileName = "Cloudreve Link"
	legacyDisksName   = ".cloudreve-disks.json"
	legacyExplorer    = ".cloudreve-explorer.json"
	maxConfigSize     = 1 << 20
)

const (
	pathMissing = iota
	pathRegular
	pathDirectory
)

func prepareProfile(base string) (profile string, err error) {
	newDir := filepath.Join(base, profileName)

	exists, kind, err := inspectPath(newDir)
	if err != nil {
		return "", err
	}
	if exists {
		if kind != pathDirectory {
			return "", errors.New("新配置路径不是普通目录")
		}
		return newDir, nil
	}

	var (
		disksData    []byte
		explorerData []byte
		hasDisks     bool
		hasExplorer  bool
		legacy       config
		preferences  drivePreferences
	)

	legacyDir := filepath.Join(base, legacyProfileName)
	legacyExists, legacyKind, err := inspectPath(legacyDir)
	if err != nil {
		return "", err
	}
	if legacyExists {
		if legacyKind != pathDirectory {
			return "", errors.New("旧配置路径不是普通目录")
		}

		disksPath := filepath.Join(legacyDir, legacyDisksName)
		disksData, hasDisks, err = readConfigFile(disksPath)
		if err != nil {
			return "", err
		}

		explorerPath := filepath.Join(legacyDir, legacyExplorer)
		explorerData, hasExplorer, err = readConfigFile(explorerPath)
		if err != nil {
			return "", err
		}

		if hasDisks {
			if err := decodeConfig(disksData, &legacy); err != nil {
				return "", errors.New("旧磁盘配置无效")
			}
			if err := validateConfig(&legacy); err != nil {
				return "", err
			}
		}

		if hasExplorer {
			if err := decodeConfig(explorerData, &preferences); err != nil {
				return "", errors.New("旧探索配置无效")
			}
		}
	}

	tempDir, err := createPrivateTempDir(base)
	if err != nil {
		return "", err
	}
	defer func() {
		if tempDir == "" {
			return
		}
		if cleanupErr := os.RemoveAll(tempDir); cleanupErr != nil && err == nil {
			err = errors.New("清理迁移临时目录失败")
		}
	}()

	if hasDisks {
		if err := writePrivateFile(filepath.Join(tempDir, "shares.json"), disksData); err != nil {
			return "", err
		}

		if hasExplorer &&
			legacy.Link.ID != "" &&
			legacy.Link.ID == preferences.Device &&
			validLetter(preferences.Letter) {
			if err := writePrivateFile(filepath.Join(tempDir, "explorer.json"), explorerData); err != nil {
				return "", err
			}
		}
	}

	from, err := windows.UTF16PtrFromString(tempDir)
	if err != nil {
		return "", errors.New("无法准备迁移目录")
	}
	to, err := windows.UTF16PtrFromString(newDir)
	if err != nil {
		return "", errors.New("无法准备配置目录")
	}

	if err := windows.MoveFile(from, to); err != nil {
		exists, kind, inspectErr := inspectPath(newDir)
		if inspectErr != nil {
			return "", inspectErr
		}
		if exists {
			if kind != pathDirectory {
				return "", errors.New("新配置路径不是普通目录")
			}
			return newDir, nil
		}
		return "", errors.New("无法发布新配置目录")
	}

	tempDir = ""
	return newDir, nil
}

func inspectPath(path string) (bool, int, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, pathMissing, nil
		}
		return false, pathMissing, errors.New("无法检查配置路径")
	}

	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return false, pathMissing, errors.New("配置路径无效")
	}
	attributes, err := windows.GetFileAttributes(ptr)
	if err != nil {
		return false, pathMissing, errors.New("无法检查配置路径")
	}

	if info.Mode()&os.ModeSymlink != 0 ||
		attributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return false, pathMissing, errors.New("拒绝链接或重解析点")
	}

	if info.IsDir() {
		return true, pathDirectory, nil
	}
	if info.Mode().IsRegular() {
		return true, pathRegular, nil
	}
	return false, pathMissing, errors.New("拒绝非普通配置文件")
}

func readConfigFile(path string) ([]byte, bool, error) {
	exists, kind, err := inspectPath(path)
	if err != nil {
		return nil, false, err
	}
	if !exists {
		return nil, false, nil
	}
	if kind != pathRegular {
		return nil, false, errors.New("拒绝非普通配置文件")
	}

	file, err := os.Open(path)
	if err != nil {
		return nil, false, errors.New("无法读取旧配置")
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return nil, false, errors.New("无法读取旧配置")
	}
	if !info.Mode().IsRegular() {
		return nil, false, errors.New("拒绝非普通配置文件")
	}
	if info.Size() > maxConfigSize {
		return nil, false, errors.New("旧配置文件过大")
	}

	data, err := io.ReadAll(io.LimitReader(file, maxConfigSize+1))
	if err != nil {
		return nil, false, errors.New("无法读取旧配置")
	}
	if len(data) > maxConfigSize {
		return nil, false, errors.New("旧配置文件过大")
	}
	return data, true, nil
}

func decodeConfig(data []byte, target any) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("配置不是对象")
	}

	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}

	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return errors.New("配置包含多余内容")
	}
	return nil
}

func validateConfig(value *config) error {
	if value == nil {
		return errors.New("旧磁盘配置无效")
	}

	paired := value.Link.ID != "" || value.Link.Secret != ""
	if !paired {
		if len(value.Shares) != 0 || !value.Paused {
			return errors.New("旧磁盘配置状态无效")
		}
		return nil
	}

	if value.Link.ID == "" || value.Link.Secret == "" {
		return errors.New("旧配对信息不完整")
	}
	if len(value.Link.Pin) != 43 || len(value.Link.Secret) != 64 {
		return errors.New("旧配对信息长度无效")
	}
	if !validAddress(value.Link.Address) {
		return errors.New("旧配对地址无效")
	}

	for _, share := range value.Shares {
		if share.Label == "" || share.Path == "" || share.Identity == "" {
			return errors.New("旧共享位置信息不完整")
		}
		if !filepath.IsAbs(share.Path) {
			return errors.New("旧共享位置路径无效")
		}
	}
	return nil
}

// Both build variants preserve the user's device drive preference on migration.
type drivePreferences struct {
	Device, Letter string
	Enabled        bool
}

func validLetter(s string) bool {
	return s == "" || len(s) == 1 && s[0] >= 'D' && s[0] <= 'Z'
}

func validAddress(address string) bool {
	if address == "" {
		return false
	}

	host, port, err := net.SplitHostPort(address)
	return err == nil && validHostPort(host, port)
}
func validHostPort(host, port string) bool {
	if host == "" || port == "" {
		return false
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		return false
	}
	return true
}

func privateSecurityAttributes() (*windows.SecurityAttributes, error) {
	current, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, errors.New("无法确定当前用户")
	}
	descriptor, err := windows.SecurityDescriptorFromString(
		"D:P(A;OICI;FA;;;" + current.User.Sid.String() + ")(A;OICI;FA;;;SY)",
	)
	if err != nil {
		return nil, errors.New("无法创建私有安全描述符")
	}

	return &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: descriptor,
		InheritHandle:      0,
	}, nil
}

func createPrivateTempDir(base string) (string, error) {
	security, err := privateSecurityAttributes()
	if err != nil {
		return "", err
	}

	for attempt := 0; attempt < 32; attempt++ {
		random := make([]byte, 16)
		if _, err := rand.Read(random); err != nil {
			return "", errors.New("无法创建迁移临时目录")
		}

		path := filepath.Join(
			base,
			".isletdrive-migrate-"+hex.EncodeToString(random),
		)
		ptr, err := windows.UTF16PtrFromString(path)
		if err != nil {
			return "", errors.New("无法创建迁移临时目录")
		}

		if err := windows.CreateDirectory(ptr, security); err == nil {
			return path, nil
		}
	}
	return "", errors.New("无法创建迁移临时目录")
}

func writePrivateFile(path string, data []byte) error {
	security, err := privateSecurityAttributes()
	if err != nil {
		return err
	}

	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return errors.New("无法创建配置文件")
	}

	handle, err := windows.CreateFile(
		ptr,
		windows.GENERIC_WRITE,
		0,
		security,
		windows.CREATE_NEW,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return errors.New("无法创建配置文件")
	}

	file := os.NewFile(uintptr(handle), path)
	if file == nil {
		_ = windows.CloseHandle(handle)
		return errors.New("无法创建配置文件")
	}

	if err := file.Chmod(0600); err != nil {
		_ = file.Close()
		return errors.New("无法设置配置文件权限")
	}

	written, writeErr := file.Write(data)
	if writeErr != nil || written != len(data) {
		_ = file.Close()
		return errors.New("写入配置文件失败")
	}

	if err := file.Sync(); err != nil {
		_ = file.Close()
		return errors.New("同步配置文件失败")
	}

	if err := file.Close(); err != nil {
		return errors.New("关闭配置文件失败")
	}
	return nil
}
