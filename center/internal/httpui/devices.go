package httpui

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"unicode"
	"unicode/utf8"

	"isletdrive.local/core/pkg/deviceindex"
)

const (
	deviceNameLimit     = 64
	deviceHostLimit     = 253
	deviceTextLimit     = 4096
	deviceIDLimit       = 128
	deviceRevisionLimit = 512
	deviceSelectedLimit = 4096
)

type deviceEndpointResponse struct {
	Address string `json:"address"`
}

type devicePairResponse struct {
	Code string `json:"code"`
	ID   string `json:"id"`
}

type deviceProbeResponse struct {
	Pin string `json:"pin"`
}

type deviceIDResponse struct {
	ID string `json:"id"`
}

type devicePairInput struct {
	Name    *string `json:"name"`
	Address *string `json:"address"`
}

type deviceProbeInput struct {
	Host *string `json:"host"`
	Port *int    `json:"port"`
}

type deviceSFTPInput struct {
	Name         *string `json:"name"`
	Host         *string `json:"host"`
	Port         *int    `json:"port"`
	User         *string `json:"user"`
	Password     *string `json:"password"`
	Root         *string `json:"root"`
	Pin          *string `json:"pin"`
	Writable     *bool   `json:"writable"`
	ConfirmWrite *bool   `json:"confirmWrite"`
}

type deviceRemoveInput struct {
	ID *string `json:"id"`
}

type deviceExplorerInput struct {
	ID      *string `json:"id"`
	Enabled *bool   `json:"enabled"`
}

type deviceStorageChangeInput struct {
	Revision     *string                `json:"revision"`
	Selected     *[]deviceStorageChoice `json:"selected"`
	ConfirmWrite *bool                  `json:"confirmWrite"`
}

type deviceStorageChoice struct {
	ID       *string `json:"id"`
	Writable *bool   `json:"writable"`
}

type deviceSettingsResponse struct {
	Revision string       `json:"revision"`
	Pools    []devicePool `json:"pools"`
	Online   *bool        `json:"online,omitempty"`
}

type devicePool struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	Total     uint64   `json:"total"`
	Free      uint64   `json:"free"`
	Available bool     `json:"available"`
	CanWrite  bool     `json:"canWrite"`
	Enabled   bool     `json:"enabled"`
	Writable  bool     `json:"writable"`
	System    *bool    `json:"system,omitempty"`
	Roots     []string `json:"roots,omitempty"`
	Limits    string   `json:"limits,omitempty"`
}

func (s *Server) deviceRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/endpoint", s.admin(s.deviceEndpoint))
	m.HandleFunc("POST /api/connect/{op}", s.admin(s.deviceConnect))
	m.HandleFunc("POST /api/explorer", s.admin(s.deviceExplorer))
	m.HandleFunc("GET /api/local", s.admin(s.deviceLocalSettings))
	m.HandleFunc("POST /api/local", s.admin(s.deviceLocalChange))
	m.HandleFunc("GET /api/devices/{id}/disks", s.admin(s.deviceManagedSettings))
	m.HandleFunc("POST /api/devices/{id}/disks", s.admin(s.deviceManagedChange))
}

func (s *Server) deviceEndpoint(w http.ResponseWriter, r *http.Request) {
	address := s.Cat.Endpoint()
	if address == "" {
		fail(w, http.StatusInternalServerError, "设备接入地址不可用")
		return
	}
	ok(w, deviceEndpointResponse{Address: address})
}

func (s *Server) deviceConnect(w http.ResponseWriter, r *http.Request) {
	switch r.PathValue("op") {
	case "pair":
		s.devicePair(w, r)
	case "probe":
		s.deviceProbe(w, r)
	case "test":
		s.deviceTest(w, r)
	case "save":
		s.deviceSave(w, r)
	case "remove":
		s.deviceRemove(w, r)
	default:
		fail(w, http.StatusNotFound, "未知操作")
	}
}

func (s *Server) devicePair(w http.ResponseWriter, r *http.Request) {
	var in devicePairInput
	if !decode(w, r, &in, 64<<10) {
		return
	}
	if in.Name == nil {
		fail(w, http.StatusBadRequest, "缺少 name 字段")
		return
	}
	if in.Address == nil {
		fail(w, http.StatusBadRequest, "缺少 address 字段")
		return
	}

	name, valid := deviceValidName(*in.Name)
	if !valid {
		fail(w, http.StatusBadRequest, "设备名称无效")
		return
	}
	address, valid := deviceValidAddress(*in.Address)
	if !valid {
		fail(w, http.StatusBadRequest, "设备地址无效")
		return
	}

	code, id, err := s.Cat.Invite(name, address)
	if err != nil {
		deviceWriteError(w, err, "无法创建设备配对码")
		return
	}
	ok(w, devicePairResponse{Code: code, ID: id})
}

func (s *Server) deviceProbe(w http.ResponseWriter, r *http.Request) {
	var in deviceProbeInput
	if !decode(w, r, &in, 64<<10) {
		return
	}
	if in.Host == nil {
		fail(w, http.StatusBadRequest, "缺少 host 字段")
		return
	}
	if in.Port == nil {
		fail(w, http.StatusBadRequest, "缺少 port 字段")
		return
	}

	host := strings.TrimSpace(*in.Host)
	if !deviceValidHost(host) || !deviceValidPort(*in.Port) {
		fail(w, http.StatusBadRequest, "主机或端口无效")
		return
	}

	pin, err := (deviceindex.Spec{Host: host, Port: *in.Port}).Probe()
	if err != nil {
		deviceWriteError(w, err, "无法探测主机指纹")
		return
	}
	ok(w, deviceProbeResponse{Pin: pin})
}

func (s *Server) deviceTest(w http.ResponseWriter, r *http.Request) {
	spec, valid := deviceReadSFTP(w, r)
	if !valid {
		return
	}
	if err := spec.Test(); err != nil {
		deviceWriteError(w, err, "设备连接测试失败")
		return
	}
	ok(w, struct{}{})
}

func (s *Server) deviceSave(w http.ResponseWriter, r *http.Request) {
	spec, valid := deviceReadSFTP(w, r)
	if !valid {
		return
	}
	id, err := s.Cat.SaveSFTP(spec)
	if err != nil {
		deviceWriteError(w, err, "无法保存设备连接")
		return
	}
	ok(w, deviceIDResponse{ID: id})
}

func (s *Server) deviceRemove(w http.ResponseWriter, r *http.Request) {
	var in deviceRemoveInput
	if !decode(w, r, &in, 64<<10) {
		return
	}
	if in.ID == nil || !deviceValidID(*in.ID) {
		fail(w, http.StatusBadRequest, "设备 ID 无效")
		return
	}
	if err := s.Cat.RemoveRemote(*in.ID); err != nil {
		deviceWriteError(w, err, "无法断开设备")
		return
	}
	if err := s.Store.ForgetDevice(*in.ID); err != nil {
		fail(w, 500, "设备已断开，收藏和最近访问记录未能清理")
		return
	}
	ok(w, struct{}{})
}

func (s *Server) deviceExplorer(w http.ResponseWriter, r *http.Request) {
	var in deviceExplorerInput
	if !decode(w, r, &in, 64<<10) {
		return
	}
	if in.ID == nil || !deviceValidID(*in.ID) {
		fail(w, http.StatusBadRequest, "设备 ID 无效")
		return
	}
	if in.Enabled == nil {
		fail(w, http.StatusBadRequest, "缺少 enabled 字段")
		return
	}
	if err := s.Cat.SetExplorer(*in.ID, *in.Enabled); err != nil {
		deviceWriteError(w, err, "无法更新浏览授权")
		return
	}
	ok(w, struct{}{})
}

func (s *Server) deviceLocalSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := s.Cat.LocalSettings()
	if err != nil {
		deviceWriteError(w, err, "无法读取本地存储设置")
		return
	}
	deviceWriteSettings(w, settings)
}

func (s *Server) deviceLocalChange(w http.ResponseWriter, r *http.Request) {
	change, valid := deviceReadStorageChange(w, r)
	if !valid {
		return
	}
	id, err := s.Cat.SetLocal(deviceindex.LocalChange{
		Revision: change.Revision,
		Selected: change.Selected,
	})
	if err != nil {
		deviceWriteError(w, err, "无法更新本地存储设置")
		return
	}
	ok(w, deviceIDResponse{ID: id})
}

func (s *Server) deviceManagedSettings(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !deviceValidID(id) {
		fail(w, http.StatusBadRequest, "设备 ID 无效")
		return
	}
	settings, err := s.Cat.ManagedSettings(id)
	if err != nil {
		deviceWriteError(w, err, "无法读取设备磁盘设置")
		return
	}
	deviceWriteSettings(w, settings)
}

func (s *Server) deviceManagedChange(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !deviceValidID(id) {
		fail(w, http.StatusBadRequest, "设备 ID 无效")
		return
	}
	change, valid := deviceReadStorageChange(w, r)
	if !valid {
		return
	}
	if err := s.Cat.SetManaged(id, deviceindex.DiskChange{
		LocalChange: deviceindex.LocalChange{
			Revision: change.Revision,
			Selected: change.Selected,
		},
		ConfirmWrite: change.ConfirmWrite,
	}); err != nil {
		deviceWriteError(w, err, "无法更新设备磁盘设置")
		return
	}
	ok(w, deviceIDResponse{ID: id})
}

func deviceReadSFTP(w http.ResponseWriter, r *http.Request) (deviceindex.Spec, bool) {
	var in deviceSFTPInput
	if !decode(w, r, &in, 64<<10) {
		return deviceindex.Spec{}, false
	}

	switch {
	case in.Name == nil:
		fail(w, http.StatusBadRequest, "缺少 name 字段")
		return deviceindex.Spec{}, false
	case in.Host == nil:
		fail(w, http.StatusBadRequest, "缺少 host 字段")
		return deviceindex.Spec{}, false
	case in.Port == nil:
		fail(w, http.StatusBadRequest, "缺少 port 字段")
		return deviceindex.Spec{}, false
	case in.User == nil:
		fail(w, http.StatusBadRequest, "缺少 user 字段")
		return deviceindex.Spec{}, false
	case in.Password == nil:
		fail(w, http.StatusBadRequest, "缺少 password 字段")
		return deviceindex.Spec{}, false
	case in.Root == nil:
		fail(w, http.StatusBadRequest, "缺少 root 字段")
		return deviceindex.Spec{}, false
	case in.Pin == nil:
		fail(w, http.StatusBadRequest, "缺少 pin 字段")
		return deviceindex.Spec{}, false
	case in.Writable == nil:
		fail(w, http.StatusBadRequest, "缺少 writable 字段")
		return deviceindex.Spec{}, false
	case in.ConfirmWrite == nil:
		fail(w, http.StatusBadRequest, "缺少 confirmWrite 字段")
		return deviceindex.Spec{}, false
	}

	name, valid := deviceValidName(*in.Name)
	if !valid {
		fail(w, http.StatusBadRequest, "设备名称无效")
		return deviceindex.Spec{}, false
	}
	host := strings.TrimSpace(*in.Host)
	if !deviceValidHost(host) || !deviceValidPort(*in.Port) {
		fail(w, http.StatusBadRequest, "主机或端口无效")
		return deviceindex.Spec{}, false
	}
	if !deviceValidUser(*in.User) {
		fail(w, http.StatusBadRequest, "用户名无效")
		return deviceindex.Spec{}, false
	}
	if !deviceValidPassword(*in.Password) {
		fail(w, http.StatusBadRequest, "密码无效")
		return deviceindex.Spec{}, false
	}
	if !deviceValidRoot(*in.Root) {
		fail(w, http.StatusBadRequest, "根目录无效")
		return deviceindex.Spec{}, false
	}
	pin := strings.TrimSpace(*in.Pin)
	if !deviceValidPin(pin) {
		fail(w, http.StatusBadRequest, "主机指纹无效")
		return deviceindex.Spec{}, false
	}
	if *in.Writable && !*in.ConfirmWrite {
		fail(w, http.StatusBadRequest, "启用可写前必须确认写入")
		return deviceindex.Spec{}, false
	}

	return deviceindex.Spec{
		Name:     name,
		Host:     host,
		Port:     *in.Port,
		User:     *in.User,
		Password: *in.Password,
		Root:     *in.Root,
		Pin:      pin,
		Writable: *in.Writable,
	}, true
}

type deviceStorageChange struct {
	Revision     string
	Selected     []deviceindex.LocalChoice
	ConfirmWrite bool
}

func deviceReadStorageChange(w http.ResponseWriter, r *http.Request) (deviceStorageChange, bool) {
	var in deviceStorageChangeInput
	if !decode(w, r, &in, 1<<20) {
		return deviceStorageChange{}, false
	}
	if in.Revision == nil {
		fail(w, http.StatusBadRequest, "缺少 revision 字段")
		return deviceStorageChange{}, false
	}
	if in.Selected == nil {
		fail(w, http.StatusBadRequest, "缺少 selected 字段")
		return deviceStorageChange{}, false
	}
	if in.ConfirmWrite == nil {
		fail(w, http.StatusBadRequest, "缺少 confirmWrite 字段")
		return deviceStorageChange{}, false
	}
	if !deviceValidRevision(*in.Revision) {
		fail(w, http.StatusBadRequest, "配置版本无效")
		return deviceStorageChange{}, false
	}
	if len(*in.Selected) > deviceSelectedLimit {
		fail(w, http.StatusBadRequest, "选择的存储项过多")
		return deviceStorageChange{}, false
	}

	selected := make([]deviceindex.LocalChoice, 0, len(*in.Selected))
	seen := make(map[string]struct{}, len(*in.Selected))
	needsConfirmation := false

	for _, choice := range *in.Selected {
		if choice.ID == nil || !deviceValidID(*choice.ID) {
			fail(w, http.StatusBadRequest, "存储项 ID 无效")
			return deviceStorageChange{}, false
		}
		if choice.Writable == nil {
			fail(w, http.StatusBadRequest, "存储项缺少 writable 字段")
			return deviceStorageChange{}, false
		}
		if _, exists := seen[*choice.ID]; exists {
			fail(w, http.StatusBadRequest, "存储项不能重复选择")
			return deviceStorageChange{}, false
		}
		seen[*choice.ID] = struct{}{}
		needsConfirmation = needsConfirmation || *choice.Writable
		selected = append(selected, deviceindex.LocalChoice{
			ID:       *choice.ID,
			Writable: *choice.Writable,
		})
	}

	if needsConfirmation && !*in.ConfirmWrite {
		fail(w, http.StatusBadRequest, "启用可写前必须确认写入")
		return deviceStorageChange{}, false
	}

	return deviceStorageChange{
		Revision:     *in.Revision,
		Selected:     selected,
		ConfirmWrite: *in.ConfirmWrite,
	}, true
}

func deviceWriteSettings(w http.ResponseWriter, settings any) {
	raw, err := json.Marshal(settings)
	if err != nil {
		fail(w, http.StatusInternalServerError, "无法生成存储设置")
		return
	}

	var response deviceSettingsResponse
	if err := json.NewDecoder(bytes.NewReader(raw)).Decode(&response); err != nil {
		fail(w, http.StatusInternalServerError, "无法生成存储设置")
		return
	}
	if response.Pools == nil {
		response.Pools = make([]devicePool, 0)
	}
	ok(w, response)
}

func deviceWriteError(w http.ResponseWriter, err error, fallback string) {
	switch {
	case errors.Is(err, deviceindex.ErrChanged):
		fail(w, http.StatusConflict, "配置已变化，请刷新后重试")
	case errors.Is(err, deviceindex.ErrBusy):
		fail(w, http.StatusConflict, "设备正忙，请稍后重试")
	case errors.Is(err, deviceindex.ErrDenied):
		fail(w, http.StatusForbidden, "操作被拒绝")
	default:
		fail(w, http.StatusInternalServerError, fallback)
	}
}

func deviceValidName(value string) (string, bool) {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > deviceNameLimit*4 || !utf8.ValidString(value) {
		return "", false
	}
	if utf8.RuneCountInString(value) > deviceNameLimit {
		return "", false
	}
	for _, r := range value {
		if unicode.IsControl(r) {
			return "", false
		}
	}
	return value, true
}

func deviceValidAddress(value string) (string, bool) {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > 1024 || !utf8.ValidString(value) {
		return "", false
	}
	host, portText, err := net.SplitHostPort(value)
	if err != nil || !deviceValidHost(host) {
		return "", false
	}
	port, err := net.LookupPort("tcp", portText)
	if err != nil || !deviceValidPort(port) {
		return "", false
	}
	return value, true
}

func deviceValidHost(host string) bool {
	if host == "" || len(host) > deviceHostLimit || !utf8.ValidString(host) {
		return false
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return true
	}

	if strings.HasSuffix(host, ".") {
		host = strings.TrimSuffix(host, ".")
	}
	if host == "" {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, c := range label {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
				(c >= '0' && c <= '9') || c == '-' || c == '_') {
				return false
			}
		}
	}
	return true
}

func deviceValidPort(port int) bool {
	return port > 0 && port <= 65535
}

func deviceValidUser(user string) bool {
	if strings.TrimSpace(user) == "" || len(user) > 256 || !utf8.ValidString(user) {
		return false
	}
	for _, r := range user {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func deviceValidPassword(password string) bool {
	return password != "" && len(password) <= deviceTextLimit &&
		utf8.ValidString(password) && !strings.ContainsRune(password, '\x00')
}

func deviceValidRoot(root string) bool {
	return strings.TrimSpace(root) != "" && len(root) <= deviceTextLimit &&
		utf8.ValidString(root) && !strings.ContainsRune(root, '\x00')
}

func deviceValidPin(pin string) bool {
	if pin == "" || len(pin) > 512 || !utf8.ValidString(pin) {
		return false
	}
	for _, r := range pin {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return true
}

func deviceValidID(id string) bool {
	if id == "" || len(id) > deviceIDLimit || !utf8.ValidString(id) {
		return false
	}
	if strings.TrimSpace(id) != id {
		return false
	}
	for _, r := range id {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return true
}

func deviceValidRevision(revision string) bool {
	if strings.TrimSpace(revision) == "" || len(revision) > deviceRevisionLimit ||
		!utf8.ValidString(revision) {
		return false
	}
	for _, r := range revision {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}
