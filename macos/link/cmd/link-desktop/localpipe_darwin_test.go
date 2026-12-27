package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Real subprocess --desktop-pipe regression: must not deadlock at startup,
// must serve localTasks immediately, accept >64KiB lines (384 KiB buffer),
// and exit cleanly on stdin EOF.
func TestDesktopPipeSubprocessStartupLocalTasksAndLargeLine(t *testing.T) {
	binDir := makeTempDir(t, "lpipebin")
	bin := filepath.Join(binDir, "link-test-worker")
	build := exec.Command("/usr/bin/env", "go", "build", "-o", bin, ".")
	build.Dir = "."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build worker: %v\n%s", err, out)
	}

	home := makeTempDir(t, "lpipehome")
	// Missing or invalid flags must not start a web listener or load a profile,
	// even if the user renames the executable.
	for _, args := range [][]string{nil, {"--desktop-pipe", "extra"}, {"--web"}} {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		probe := exec.CommandContext(ctx, bin, args...)
		probe.Env = append(os.Environ(), "HOME="+home)
		probe.Stdin = strings.NewReader("{\"Op\":\"state\"}\n")
		out, err := probe.CombinedOutput()
		cancel()
		if err != nil || len(out) != 0 {
			t.Fatalf("unexpected worker start with %v: %v %q", args, err, out)
		}
	}
	cmd := exec.Command(bin, "--desktop-pipe")
	cmd.Env = append(os.Environ(), "HOME="+home)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()

	reader := bufio.NewReaderSize(stdout, 512*1024)
	type reply struct {
		line string
		err  error
	}
	readOne := func(timeout time.Duration) (string, error) {
		ch := make(chan reply, 1)
		go func() {
			l, e := reader.ReadString('\n')
			ch <- reply{l, e}
		}()
		select {
		case r := <-ch:
			return r.line, r.err
		case <-time.After(timeout):
			return "", contextTimeoutErr{}
		}
	}

	// 1. Immediate localTasks must return data without deadlock.
	if _, err := ioWriteString(stdin, `{"Op":"localTasks","Code":"{\"op\":\"tasks\"}"}`+"\n"); err != nil {
		t.Fatal(err)
	}
	line, err := readOne(8 * time.Second)
	if err != nil {
		t.Fatalf("no reply to initial localTasks (deadlock? stderr=%s): %v", stderr.String(), err)
	}
	if !strings.Contains(line, `"data"`) || !strings.Contains(line, `"tasks"`) {
		t.Fatalf("unexpected initial localTasks reply: %s", line)
	}

	// 2. Send a ~120 KiB JSON line (exceeds old 64 KiB scanner default) and verify worker stays alive.
	bigCode := strings.Repeat("x", 120*1024)
	payload, _ := json.Marshal(map[string]string{"Op": "localTasks", "Code": bigCode})
	if _, err := stdin.Write(append(payload, '\n')); err != nil {
		t.Fatal(err)
	}
	line, err = readOne(8 * time.Second)
	if err != nil {
		t.Fatalf("no reply to >64KiB line (scanner limit?): %v", err)
	}
	if !strings.Contains(line, `"error"`) {
		t.Fatalf("expected validation error for big garbage Code, got: %s", line[:min(200, len(line))])
	}

	// 3. Follow-up normal localTasks still works, then EOF clean exit.
	if _, err := ioWriteString(stdin, `{"Op":"localTasks","Code":"{\"op\":\"tasks\"}"}`+"\n"); err != nil {
		t.Fatal(err)
	}
	line, err = readOne(8 * time.Second)
	if err != nil || !strings.Contains(line, `"tasks"`) {
		t.Fatalf("follow-up localTasks failed: %s err=%v", line, err)
	}
	_ = stdin.Close()
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatalf("worker did not exit on stdin EOF; stderr=%s", stderr.String())
	}
}

type contextTimeoutErr struct{}

func (contextTimeoutErr) Error() string { return "timeout waiting for worker reply" }

func ioWriteString(w interface{ Write([]byte) (int, error) }, s string) (int, error) {
	return w.Write([]byte(s))
}
