package deviceindex

import (
	"context"
	"github.com/pkg/sftp"
	"io"
	"net"
	"os"
	"time"
)

// The Linux node has no direct disk permissions. Use a second, identically
// scoped connection to link-volumes while a peer transfer is active. A changed
// inventory fails closed and leaves ordinary SFTP in charge of reconnecting.
func managedLAN(socket string, active []ManagedDisk, request any, scoped bool) lanOpen {
	return func(ctx context.Context) (store lanStore, err error) {
		conn, err := (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", socket)
		if err != nil {
			return store, err
		}
		cancel := context.AfterFunc(ctx, func() { conn.Close() })
		defer func() {
			if err != nil {
				cancel()
				conn.Close()
			}
		}()
		conn.SetDeadline(time.Now().Add(7 * time.Second))
		fresh, err := readManagedInventory(conn, scoped)
		if err != nil || len(fresh) != len(active) {
			return store, errLAN
		}
		for i, d := range fresh {
			if d.ID != active[i].ID || !sameDefinition(d, active) || d.CanWrite != active[i].CanWrite || d.Available != active[i].Available {
				return store, errLAN
			}
		}
		var ok bool
		if sendFrame(conn, request) != nil || readFrame(conn, &ok) != nil || !ok {
			return store, errLAN
		}
		client, err := sftp.NewClientPipe(conn, conn)
		if err != nil {
			return store, err
		}
		conn.SetDeadline(time.Time{})
		return lanStore{
			read:    func(p string) (io.ReaderAt, error) { return client.Open("/" + p) },
			create:  func(p string) (io.WriterAt, error) { return client.OpenFile("/"+p, os.O_CREATE|os.O_EXCL|os.O_WRONLY) },
			release: func() { cancel(); conn.Close(); client.Close() },
		}, nil
	}
}
