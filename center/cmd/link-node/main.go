// Command link-node keeps a headless Linux storage device connected without
// exporting a single path until the operator explicitly configures volumes.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	di "isletdrive.local/core/pkg/deviceindex"
)

var paired = errors.New("registration complete")

func statePath() (string, error) {
	base := os.Getenv("STATE_DIRECTORY")
	if base == "" || !filepath.IsAbs(base) || strings.Contains(base, ":") || filepath.Clean(base) == "/" {
		return "", di.ErrPath
	}
	st, e := os.Stat(base)
	if e != nil || !st.IsDir() || st.Mode().Perm()&0077 != 0 {
		return "", di.ErrDenied
	}
	return filepath.Join(base, "device.json"), nil
}
func create(file string, link di.Link) error {
	if !valid(link) {
		return di.ErrDenied
	}
	f, err := os.CreateTemp(filepath.Dir(file), ".new-device-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(link)
	if err == nil {
		err = f.Sync()
	}
	if ce := f.Close(); err == nil {
		err = ce
	}
	if err != nil {
		return err
	}
	// Never overwrite a previous pairing.
	if err = os.Link(f.Name(), file); err != nil {
		return err
	}
	if dir, e := os.Open(filepath.Dir(file)); e == nil {
		_ = dir.Sync()
		dir.Close()
	}
	return nil
}
func valid(l di.Link) bool {
	return strings.HasPrefix(l.ID, "link-") && len(l.ID) == 37 && len(l.Secret) == 64 &&
		len(l.Pin) == 43 && l.Address != "" && l.Folder == "" && !l.Writable
}
func load(file string) (di.Link, error) {
	var link di.Link
	st, e := os.Lstat(file)
	if e != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Size() > 8192 {
		return link, di.ErrDenied
	}
	b, e := os.ReadFile(file)
	if e != nil || json.Unmarshal(b, &link) != nil || !valid(link) {
		return di.Link{}, di.ErrDenied
	}
	return link, nil
}
func register(ctx context.Context, file string, input io.Reader) error {
	if _, e := os.Lstat(file); !os.IsNotExist(e) {
		return di.ErrExists
	}
	raw, e := io.ReadAll(io.LimitReader(input, 1025))
	if e != nil || len(raw) > 1024 {
		return di.ErrPath
	}
	code := strings.TrimSpace(string(raw))
	if code == "" {
		return di.ErrPath
	}
	var l di.Link
	e = l.ServeEmpty(ctx, code, func(link di.Link) error {
		if e := create(file, link); e != nil {
			return e
		}
		return paired
	}, func() {})
	if errors.Is(e, paired) {
		return nil
	}
	return e
}

func run() int {
	file, err := statePath()
	if err != nil || len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "Private STATE_DIRECTORY and pair, check, serve, managed or managed-web required")
		return 78
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if os.Args[1] == "pair" && len(os.Args) == 2 {
		ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		if err := register(ctx, file, os.Stdin); err != nil {
			fmt.Fprintln(os.Stderr, "Registration failed or already configured. Existing profile preserved.")
			return 1
		}
		fmt.Println("Paired. Zero volumes enabled.")
		return 0
	}
	l, err := load(file)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Missing or unsafe device profile")
		return 78
	}
	if os.Args[1] == "check" && len(os.Args) == 2 {
		fmt.Println("Valid read-only pairing. No default folder.")
		return 0
	}
	if os.Args[1] == "managed-web" && len(os.Args) == 2 {
		return runManagedWeb(ctx, file, l)
	}
	managed := os.Args[1] == "managed" && len(os.Args) == 2
	if os.Args[1] != "serve" && !managed {
		return 78
	}
	// Each optional NAME=/absolute/path argument is an explicit, read-only
	// allowlist entry. The systemd unit has none. Never guess a mount path.
	var shares []di.Volume
	for _, v := range os.Args[2:] {
		name, root, ok := strings.Cut(v, "=")
		if !ok || name == "" || !filepath.IsAbs(root) || root != filepath.Clean(root) || root == "/" || !strings.HasPrefix(root, "/srv/cloudreve-selected/") {
			return 78
		}
		shares = append(shares, di.Volume{Path: root, Label: name, Write: false})
	}
	ready := func() { fmt.Printf("Connected. Shared roots: %d. Read only.\n", len(shares)) }
	backoff := time.Second * 3
	for ctx.Err() == nil {
		start := time.Now()
		if managed {
			err = l.ServeManaged(ctx, volumeSocket, func(n int) { fmt.Printf("Connected. Shared volumes: %d. Managed mode.\n", n) })
		} else if len(shares) == 0 {
			err = l.ServeEmpty(ctx, "", nil, ready)
		} else {
			err = l.ServeVolumes(ctx, "", shares, []string{filepath.Dir(file), "/etc", "/proc", "/sys", "/dev", "/home", "/root", "/run", "/var/lib"}, nil, ready)
		}
		if ctx.Err() != nil {
			return 0
		}
		if errors.Is(err, di.ErrUnpaired) {
			fmt.Fprintln(os.Stderr, "Pairing revoked. Reconnect disabled.")
			return 77
		}
		if time.Since(start) > time.Minute {
			backoff = 3 * time.Second
		}
		fmt.Fprintln(os.Stderr, "Link unavailable. Retrying.")
		select {
		case <-ctx.Done():
			return 0
		case <-time.After(backoff):
		}
		if !managed || time.Since(start) < 4*time.Second {
			backoff = min(time.Minute, backoff*2)
		}
	}
	return 0
}
func main() { os.Exit(run()) }
