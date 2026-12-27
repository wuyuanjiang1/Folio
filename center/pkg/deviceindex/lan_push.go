// Copyright (c) 2026 IsletDrive contributors. MIT.
package deviceindex

import (
	"context"
	"encoding/json"
	"sync"
	"time"
)

// This shim lives in the native worker (also in link-node), not the WebView.
// Only a successful authenticated sendStart may install a peer channel. No
// local UI field can specify an address, a certificate or a destination path.
type lanUpload struct {
	mu     sync.Mutex
	idle   *time.Timer
	stream *lanStream
	ticket string
}

var lanUploads sync.Map

func (l Link) uploadKey(session, id string) string {
	return digest([]byte("folio-local-v1\x00" + l.Pin + "\x00" + l.ID + "\x00" + l.Secret + "\x00" + session + "\x00" + id))
}
func (a *lanUpload) forget(k string) {
	lanUploads.CompareAndDelete(k, a)
	if a.idle != nil {
		a.idle.Stop()
	}
	if a.stream != nil {
		a.stream.conn.Close()
		a.stream = nil
	}
}
func (a *lanUpload) expire(k string) {
	if a.idle != nil {
		a.idle.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(30*time.Minute, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.idle == timer {
			a.forget(k)
		}
	})
	a.idle = timer
}

func (l Link) Library(ctx context.Context, session string, payload json.RawMessage) (LibraryReply, error) {
	if len(payload) > LibraryRequestLimit {
		return LibraryReply{}, ErrPath
	}
	var r struct {
		Op, ID string
		Offset int64
		Body   []byte
	}
	if json.Unmarshal(payload, &r) != nil {
		return LibraryReply{}, ErrPath
	}
	if r.Op == "sendStart" {
		reply, err := l.libraryRoundTrip(ctx, session, payload)
		var rec struct {
			ID             string
			Direct, Sealed bool
			Offset         int64
		}
		if err != nil || reply.Status != 200 || json.Unmarshal(reply.Data, &rec) != nil || !lanHex(rec.ID, 32) {
			return reply, err
		}
		k := l.uploadKey(session, rec.ID)
		if previous, found := lanUploads.Load(k); found {
			a := previous.(*lanUpload)
			a.mu.Lock()
			fallback := a.stream == nil
			a.forget(k)
			a.mu.Unlock()
			if fallback {
				return reply, err
			}
		}
		if rec.Direct && !rec.Sealed && rec.Offset == 0 {
			attempt, cancel := context.WithTimeout(ctx, 5500*time.Millisecond)
			defer cancel()
			req, _ := json.Marshal(map[string]string{"op": "lanOffer", "id": rec.ID})
			result, e := l.libraryRoundTrip(attempt, session, req)
			var offer lanOffer
			if e != nil || result.Status != 200 || json.Unmarshal(result.Data, &offer) != nil {
				return reply, err
			}
			w, e := lanConnect(attempt, &offer)
			if e == nil {
				a := &lanUpload{stream: w, ticket: offer.ID}
				a.mu.Lock()
				if _, loaded := lanUploads.LoadOrStore(k, a); loaded {
					w.conn.Close()
				} else {
					a.expire(k)
				}
				a.mu.Unlock()
			}
		}
		return reply, err
	}
	if (r.Op == "sendChunk" || r.Op == "sendSeal" || r.Op == "sendAbort") && lanHex(r.ID, 32) {
		k := l.uploadKey(session, r.ID)
		if raw, ok := lanUploads.Load(k); ok {
			a := raw.(*lanUpload)
			a.mu.Lock()
			defer a.mu.Unlock()
			w := a.stream
			retry := func() (LibraryReply, error) {
				if a.stream != nil {
					a.stream.conn.Close()
					a.stream = nil
				}
				a.expire(k)
				return LibraryReply{Status: 503, Error: "直连中断，正在切换中心转发"}, nil
			}
			if r.Op == "sendAbort" {
				a.forget(k)
			} else if w == nil || ctx.Err() != nil {
				return retry()
			} else if r.Op == "sendChunk" {
				if r.Offset != w.offset {
					return retry()
				}
				stop := context.AfterFunc(ctx, func() { w.conn.Close() })
				h, e := w.chunk(r.Body)
				stop()
				if e != nil {
					return retry()
				}
				a.expire(k)
				data, _ := json.Marshal(map[string]any{"id": r.ID, "offset": w.offset, "digest": h, "route": "lan"})
				return LibraryReply{Status: 200, Data: data}, nil
			} else {
				if w.offset != w.total {
					return retry()
				}
				req, _ := json.Marshal(map[string]string{"op": "lanSeal", "id": r.ID, "nonce": a.ticket, "q": w.sum()})
				result, e := l.libraryRoundTrip(ctx, session, req)
				if e != nil || (result.Status != 200 && result.Status != 401 && result.Status != 403) {
					return retry()
				}
				a.forget(k)
				return result, e
			}
		}
	}
	return l.libraryRoundTrip(ctx, session, payload)
}
