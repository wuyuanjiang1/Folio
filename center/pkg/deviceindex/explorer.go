package deviceindex

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

// Never send a viewer hello to an older hub: an old agent handshake would
// displace the device's live storage connection. ALPN separates both roles.
const explorerProtocol = "cloudreve-explorer/1"
const explorerBusyReply = "!busy"

var ErrExplorerBusy = errors.New("设备浏览连接繁忙，请稍后重试")

// A deadline on the underlying connection also bounds uncancellable SFTP
// metadata requests. The mount sends a heartbeat every 15 seconds.
type explorerConn struct{ net.Conn }

func (c explorerConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if n > 0 {
		_ = c.SetReadDeadline(time.Now().Add(40 * time.Second))
	}
	return n, err
}
func (c explorerConn) Write(b []byte) (int, error) {
	_ = c.SetWriteDeadline(time.Now().Add(25 * time.Second))
	return c.Conn.Write(b)
}

const explorerACL = ".link-explorer.json"

func (h *Hub) loadExplorer() {
	h.sessions = make(map[net.Conn]string)
	h.libraryEpoch = make(map[string]uint64)
	h.libraryPeers = make(map[net.Conn]string)
	h.explorer = make(map[string]bool)
	data, err := os.ReadFile(filepath.Join(h.dir, explorerACL))
	if err == nil {
		var grants map[string]bool
		if json.Unmarshal(data, &grants) == nil && grants != nil {
			h.explorer = grants
		}
	}
}
func (c *Catalog) DeviceInfo(d *Device) Info {
	info := d.Info()
	settings := d.diskSettings()
	info.Disks = settings.Effective()
	if len(info.Disks) != 0 {
		info.Writable = false
		for _, p := range info.Disks {
			info.Writable = info.Writable || p.Enabled && p.Writable
		}
	}
	if c.hub != nil && info.Kind == "agent" {
		c.hub.mu.Lock()
		info.Explorer = c.hub.explorer[d.ID] && c.hub.items[d.ID] == d
		info.Transfer = info.Explorer && c.hub.explorer[copyGrant(d.ID)]
		c.hub.mu.Unlock()
	}
	return info
}
func (h *Hub) saveExplorer() error { return h.saveExplorerRetiring("") }

func (h *Hub) saveExplorerRetiring(retired string) error {
	next := make(map[string]bool, len(h.explorer))
	if retired != "" && h.items[retired] != nil {
		next[nodeGrantPrefix(retired)+key()] = true
	}
	for k, v := range h.explorer {
		if rest, ok := strings.CutPrefix(k, "node-send/"); ok {
			id, _, ok := strings.Cut(rest, "/")
			if !ok || id == retired || h.items[id] == nil {
				continue
			}
		}
		if rest, ok := strings.CutPrefix(k, "send/"); ok {
			id, _, ok := strings.Cut(rest, "/")
			if !ok || !h.explorer[id] || !h.explorer[copyGrant(id)] {
				continue
			}
		}
		next[k] = v
	}
	b, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if err = atomicWrite(filepath.Join(h.dir, explorerACL), b); err == nil {
		h.explorer = next
	}
	return err
}
func (h *Hub) disconnectViewers(id string) {
	for conn, viewer := range h.sessions {
		if id == "" || viewer == id {
			// Do not block the catalog lock on a slow network peer.
			conn.SetDeadline(time.Now())
			go conn.Close()
		}
	}
}
func (h *Hub) removedFromExplorer(id string) {
	// This may also be a *target* with open handles on other viewers.
	h.disconnectViewers("")
	h.retireLibrary(id)
	if h.explorer[id] || h.explorer[copyGrant(id)] || h.nodeGeneration(id) != "" {
		delete(h.explorer, copyGrant(id))
		delete(h.explorer, id)
		_ = h.saveExplorer()
	}
}
func (c *Catalog) SetExplorer(id string, enabled bool) error {
	h := c.hub
	if h == nil {
		return ErrDenied
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.items[id]
	if d == nil || d.remote.spec.Kind != "agent" {
		return ErrDenied
	}
	was := h.explorer[id]
	copyWas := h.explorer[copyGrant(id)]
	if !enabled || !was {
		delete(h.explorer, copyGrant(id))
	}
	if enabled {
		h.explorer[id] = true
	} else {
		delete(h.explorer, id)
	}
	if err := h.saveExplorerGrant(id, enabled); err != nil {
		if copyWas {
			h.explorer[copyGrant(id)] = true
		}
		if was {
			h.explorer[id] = true
		} else {
			delete(h.explorer, id)
		}
		return err
	}
	if !enabled {
		h.retireLibrary(id)
		h.disconnectViewers(id)
	}
	return nil
}

// Allow a mounted volume, concurrent previews, two download workers and
// a short-lived preflight on the same machine. Only authenticated viewers
// receive a busy response. They may reconnect without requesting a new grant.
const maxDeviceViewers = 10

func (h *Hub) registerViewer(conn net.Conn, a hello) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.items[a.ID]
	if a.Token != "" || a.ID == "" || len(a.Secret) != 64 || d == nil || d.remote.spec.Kind != "agent" ||
		d.remote.spec.Hash != digest([]byte(a.Secret)) || !h.explorer[a.ID] {
		return ErrDenied
	}
	count := 0
	for _, id := range h.sessions {
		if id == a.ID {
			count++
		}
	}
	if count >= maxDeviceViewers {
		return ErrExplorerBusy
	}
	h.sessions[conn] = a.ID
	return nil
}
func (h *Hub) serveExplorer(conn net.Conn, a hello) {
	if err := h.registerViewer(conn, a); err != nil {
		status := ""
		if errors.Is(err, ErrExplorerBusy) {
			status = explorerBusyReply
		}
		_ = sendFrame(conn, status)
		return
	}
	defer func() { h.mu.Lock(); delete(h.sessions, conn); h.mu.Unlock() }()
	if sendFrame(conn, a.ID) != nil {
		return
	}
	conn.SetDeadline(time.Time{})
	view := &explorerView{catalog: h.catalog, viewer: a.ID, slots: make(chan struct{}, 128)}
	server := sftp.NewRequestServer(timedConn{conn}, sftp.Handlers{FileList: view, FileGet: view, FilePut: view, FileCmd: view})
	defer server.Close()
	_ = server.Serve()
}

// OpenExplorer returns a read-only SFTP view over the pinned pairing channel.
// Neither regular agent sessions nor one-use pairing tokens authorize it.
func (l Link) OpenExplorer(ctx context.Context) (*sftp.Client, error) {
	if l.ID == "" || len(l.Secret) != 64 {
		return nil, ErrUnpaired
	}
	cfg := l.tlsConfig()
	cfg.NextProtos = []string{explorerProtocol}
	dialer := tls.Dialer{NetDialer: &net.Dialer{Timeout: 7 * time.Second}, Config: cfg}
	conn, err := dialer.DialContext(ctx, "tcp", l.Address)
	if err != nil {
		return nil, err
	}
	ok := false
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer func() {
		stop()
		if !ok {
			conn.Close()
		}
	}()
	if conn.(*tls.Conn).ConnectionState().NegotiatedProtocol != explorerProtocol {
		return nil, ErrDenied
	}
	conn.SetDeadline(time.Now().Add(8 * time.Second))
	if err = sendFrame(conn, hello{ID: l.ID, Secret: l.Secret}); err != nil {
		return nil, err
	}
	var id string
	if err = readFrame(conn, &id); err != nil {
		return nil, err
	}
	if id == explorerBusyReply {
		return nil, ErrExplorerBusy
	}
	if id != l.ID {
		return nil, ErrDenied
	}
	stream := explorerConn{conn}
	client, err := sftp.NewClientPipe(stream, stream, sftp.MaxConcurrentRequestsPerFile(16))
	if err != nil {
		return nil, err
	}
	ok = true
	return client, nil
}

type explorerView struct {
	catalog *Catalog
	viewer  string
	slots   chan struct{}
}

// Sum unique mounted volumes per device, never indexed bytes or user quotas.
func (v *explorerView) StatVFS(req *sftp.Request) (*sftp.StatVFS, error) {
	devices := v.devices()
	filter := ""
	if req.Filepath != "/" {
		d, rel, e := v.resolve(req.Filepath)
		if e != nil {
			return nil, e
		}
		devices = map[string]*Device{d.ID: d}
		filter = rel
	}
	st := &sftp.StatVFS{Bsize: 4096, Frsize: 4096, Flag: 1, Namemax: 255}
	for _, d := range devices {
		seen := map[int]bool{}
		for _, sp := range d.Info().Spaces {
			if filter != "" && filter != sp.Path {
				continue
			}
			if seen[sp.Disk] {
				continue
			}
			seen[sp.Disk] = true
			st.Blocks += sp.Total / 4096
			st.Bfree += sp.Free / 4096
		}
	}
	st.Bavail = st.Bfree
	return st, nil
}

func (v *explorerView) Filecmd(*sftp.Request) error                  { return os.ErrPermission }
func (v *explorerView) Filewrite(*sftp.Request) (io.WriterAt, error) { return nil, os.ErrPermission }

func explorerName(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, s)
	s = strings.Trim(strings.TrimSpace(s), ". ")
	if utf8.RuneCountInString(s) > 70 {
		s = string([]rune(s)[:70])
	}
	if s == "" {
		s = "设备"
	}
	base, _, _ := strings.Cut(strings.ToUpper(s), ".")
	if base == "CON" || base == "PRN" || base == "AUX" || base == "NUL" || (len(base) == 4 && (base[:3] == "COM" || base[:3] == "LPT")) {
		s = "_" + s
	}
	return s
}
func (v *explorerView) devices() map[string]*Device { return v.catalog.ExplorerNames(v.viewer, false) }

// ExplorerNames uses the same stable label rules for both indexes and the SFTP namespace.
func (c *Catalog) ExplorerNames(viewer string, includeOffline bool) map[string]*Device {
	// Include offline names when resolving collisions, so a reconnect never
	// silently redirects an existing path to a different device.
	type item struct {
		d      *Device
		name   string
		online bool
	}
	var items []item
	counts := map[string]int{}
	for _, d := range c.All() {
		info := d.Info()
		n := explorerName(info.Name)
		if info.ID == viewer {
			n += " (本机)"
		}
		counts[strings.ToUpper(n)]++
		items = append(items, item{d, n, info.Online})
	}
	out := map[string]*Device{}
	used := map[string]bool{}
	for _, it := range items {
		n := it.name
		if counts[strings.ToUpper(n)] > 1 || used[strings.ToUpper(n)] {
			n += " (" + digest([]byte(it.d.ID))[:8] + ")"
			for used[strings.ToUpper(n)] {
				n += "_"
			}
		}
		used[strings.ToUpper(n)] = true
		if includeOffline || it.online {
			out[n] = it.d
		}
	}
	return out
}
func explorerPart(name string) bool {
	// Windows Shell reads these files automatically when a folder is opened.
	return safe(name) && !strings.EqualFold(name, "desktop.ini") && !strings.EqualFold(name, "autorun.inf")
}
func (v *explorerView) resolve(p string) (*Device, string, error) {
	p = strings.TrimPrefix(p, "/")
	label, rel, _ := strings.Cut(p, "/")
	d := v.devices()[label]
	if d == nil || (rel != "" && !valid(rel)) {
		return nil, "", os.ErrNotExist
	}
	if rel != "" {
		for _, s := range strings.Split(rel, "/") {
			if !explorerPart(s) {
				return nil, "", os.ErrPermission
			}
		}
	}
	return d, rel, nil
}
func (v *explorerView) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	stat := req.Method == "Stat" || req.Method == "Lstat"
	if !stat && req.Method != "List" {
		return nil, os.ErrPermission
	}
	if req.Filepath == "/" {
		if stat {
			return files{labelDir("/")}, nil
		}
		out := files{}
		for label := range v.devices() {
			out = append(out, labelDir(label))
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Name() < out[j].Name() })
		return out, nil
	}
	d, rel, err := v.resolve(req.Filepath)
	if err != nil {
		return nil, err
	}
	view := d.indexView()
	if view.retired || !view.scope.allowsEntry(rel, true) {
		return nil, os.ErrNotExist
	}
	if stat && rel == "" {
		return files{labelDir(strings.TrimPrefix(req.Filepath, "/"))}, nil
	}
	r, err := d.root()
	if err != nil {
		return nil, os.ErrNotExist
	}
	defer r.Close()
	if rel == "" {
		rel = "."
	}
	if stat {
		st, e := inspect(r, rel)
		if e != nil {
			return nil, os.ErrNotExist
		}
		return files{st}, nil
	}
	f, err := folder(r, rel)
	if err != nil {
		return nil, os.ErrNotExist
	}
	defer f.Close()
	var entries []os.FileInfo
	if r.client != nil {
		entries, err = r.client.ReadDirContext(req.Context(), r.at(rel))
	} else {
		entries, err = f.File.Readdir(-1)
	}
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, os.ErrPermission
	}
	out := files{}
	list := make([]Entry, 0, len(entries))
	for _, st := range entries {
		p := path.Join(rel, st.Name())
		if explorerPart(st.Name()) && visibleEntry(p, st) && view.scope.indexAllowedPath(p, st.IsDir()) && (r.deny == nil || !r.deny(p, st)) {
			out = append(out, st)
			list = append(list, Entry{Path: p, Dir: st.IsDir(), Size: st.Size(), Modified: st.ModTime().UTC()})
		}
	}
	if !view.current() {
		return nil, os.ErrNotExist
	}
	if rel == "." {
		rel = ""
	}
	d.rememberListing(view, rel, list)
	return out, nil
}

type explorerHandle struct {
	io.ReaderAt
	f     fileReader
	s     *storage
	slots chan struct{}
}

func (h *explorerHandle) Close() error {
	defer func() { <-h.slots }()
	defer h.s.Close()
	return h.f.Close()
}
func (v *explorerView) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	d, rel, e := v.resolve(req.Filepath)
	if e != nil || rel == "" {
		return nil, os.ErrNotExist
	}
	select {
	case v.slots <- struct{}{}:
	default:
		return nil, os.ErrPermission
	}
	keep := false
	defer func() {
		if !keep {
			<-v.slots
		}
	}()
	r, e := d.root()
	if e != nil {
		return nil, os.ErrNotExist
	}
	defer func() {
		if !keep {
			r.Close()
		}
	}()
	before, e := inspect(r, rel)
	if e != nil || !before.Mode().IsRegular() {
		return nil, os.ErrPermission
	}
	f, e := r.Open(rel)
	if e != nil {
		return nil, os.ErrPermission
	}
	opened, e := f.Stat()
	ra, ok := f.(io.ReaderAt)
	if e != nil || !ok || !opened.Mode().IsRegular() || opened.Size() != before.Size() || !opened.ModTime().Equal(before.ModTime()) || r.Root != nil && !os.SameFile(before, opened) {
		f.Close()
		return nil, os.ErrPermission
	}
	keep = true
	return &explorerHandle{ra, f, r, v.slots}, nil
}
