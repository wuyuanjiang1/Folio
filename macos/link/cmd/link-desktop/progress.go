// Download progress adapted from IsletDrive for Windows.
// Copyright (c) 2026 IsletDrive contributors. MIT, see ../../../LICENSE-IsletDrive.

package main

import (
	"math"
	"time"
)

// Only the basename chosen in the native dialog leaves the worker. Neither
// endpoint, the destination directory nor preview bytes belong in a snapshot.
type downloadView struct {
	ID, Name, State, Message                       string
	Bytes, Total, BytesPerSecond, RemainingSeconds int64
	Stalled                                        bool
}

type sample struct {
	at    time.Time
	bytes int64
}

type rateMeter struct {
	// Keep a bounded set of monotonic samples even for memory-speed sources.
	samples []sample
	latest  time.Time
}

func (m *rateMeter) record(now time.Time, n int64) {
	m.latest = now
	if k := len(m.samples); k > 0 && now.Sub(m.samples[k-1].at) < 150*time.Millisecond {
		return
	}
	if len(m.samples) >= 32 {
		m.samples = m.samples[1:]
	}
	m.samples = append(m.samples, sample{now, n})
}

func (m *rateMeter) read(now time.Time, n int64) (int64, bool) {
	if m.latest.IsZero() {
		return 0, false
	}
	if now.Sub(m.latest) >= 4*time.Second {
		return 0, true
	}
	if n <= 0 || len(m.samples) == 0 {
		return 0, false
	}
	base := m.samples[0]
	// Include the last sample preceding the window so slow reads still count.
	for _, s := range m.samples[1:] {
		if now.Sub(s.at) < 4*time.Second {
			break
		}
		base = s
	}
	elapsed := now.Sub(base.at)
	if elapsed < 350*time.Millisecond || n <= base.bytes {
		return 0, false
	}
	return int64(math.Round(float64(n-base.bytes) / elapsed.Seconds())), false
}

func (j *fileJob) progress(now time.Time) downloadView {
	j.Lock()
	defer j.Unlock()
	v := downloadView{ID: j.ID, Name: j.saveName, State: j.State, Message: j.Message, Total: j.Total, Bytes: j.Bytes, RemainingSeconds: -1}
	switch v.State {
	case "done":
		v.RemainingSeconds = 0
	case "working":
		if j.canceling {
			v.State = "canceling"
		} else if j.committing || j.Bytes == j.Total && !j.rate.latest.IsZero() {
			v.State = "saving"
		} else if j.rate.latest.IsZero() {
			v.State = "connecting"
		} else {
			v.BytesPerSecond, v.Stalled = j.rate.read(now, j.Bytes)
			if v.BytesPerSecond > 0 && j.Total > j.Bytes {
				v.RemainingSeconds = 1 + (j.Total-j.Bytes-1)/v.BytesPerSecond
			}
		}
	}
	return v
}

// Cancel and final publication form one decision. If publication has already
// begun the UI must wait for the actual file result instead of claiming cancel.
func (j *fileJob) askCancel() bool {
	j.Lock()
	defer j.Unlock()
	if j.State != "working" || j.committing {
		return false
	}
	j.canceling = true
	j.cancel()
	return true
}
func (j *fileJob) beginCommit() bool {
	j.Lock()
	defer j.Unlock()
	if j.canceling {
		return false
	}
	j.committing = true
	return true
}
func (j *fileJob) busy() bool {
	j.Lock()
	defer j.Unlock()
	return j.State == "working"
}
func (j *fileJob) finish(err error) {
	j.Lock()
	defer j.Unlock()
	switch {
	case j.canceling && !j.committing:
		j.State = "canceled"
		j.Message = ""
	case err != nil:
		j.State = "error"
		j.Message = err.Error()
	default:
		j.State = "done"
	}
}
