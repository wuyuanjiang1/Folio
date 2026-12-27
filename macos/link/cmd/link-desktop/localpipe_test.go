package main

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestLocalPipeStartupAndActionDoNotDeadlock(t *testing.T) {
	dir := makeTempDir(t, "lpipe")
	m := &manager{dir: dir, exe: filepath.Join(dir, "worker"), location: filepath.Join(dir, "shares.json"), status: "paused", desktop: true}
	done := make(chan error, 1)
	go func() {
		// Simulate main --desktop-pipe initialization order (m.Lock then Unlock then startLocalQueueOnPipe).
		m.Lock()
		m.explorer = nil
		m.Unlock()
		m.startLocalQueueOnPipe()
		if _, err := m.action(request{Op: "localTasks", Code: `{"op":"tasks"}`}); err != nil {
			done <- err
			return
		}
		// localQueue with bad payload must return error promptly without deadlock.
		if _, err := m.action(request{Op: "localQueue", Code: "[]"}); err == nil {
			done <- errors.New("expected localQueue validation error")
			return
		}
		m.closeLocalQueue()
		done <- nil
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("deadlock in pipe startup or localTasks action")
	}
}
