// Download progress adapted from IsletDrive for Windows.
// Copyright (c) 2026 IsletDrive contributors. MIT, see ../../../LICENSE-IsletDrive.

package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	di "github.com/cloudreve/Cloudreve/v4/pkg/deviceindex"
)

func demoDownload() (*fileJob, context.Context) {
	ctx, cancel := context.WithCancel(context.Background())
	return &fileJob{jobView: jobView{ID: "job", State: "working", Total: 10 << 20}, cancel: cancel, saveName: "资料.bin"}, ctx
}
func TestProgressTiming(t *testing.T) {
	j, _ := demoDownload()
	defer j.cancel()
	start := time.Unix(1, 0)
	if v := j.progress(start); v.State != "connecting" || v.RemainingSeconds != -1 {
		t.Fatal(v)
	}
	j.rate.record(start, 0)
	j.Bytes = 100
	if v := j.progress(start.Add(100 * time.Millisecond)); v.BytesPerSecond != 0 || v.RemainingSeconds != -1 {
		t.Fatal(v)
	}
	for n := 1; n <= 5; n++ {
		j.Bytes = int64(n) << 20
		j.rate.record(start.Add(time.Duration(n)*time.Second), j.Bytes)
	}
	if v := j.progress(start.Add(5 * time.Second)); v.BytesPerSecond != 1<<20 || v.RemainingSeconds != 5 || v.Stalled {
		t.Fatal(v)
	}
	if v := j.progress(start.Add(9 * time.Second)); v.BytesPerSecond != 0 || !v.Stalled || v.RemainingSeconds != -1 {
		t.Fatal(v)
	}
	j.Bytes = 6 << 20
	j.rate.record(start.Add(11*time.Second), j.Bytes)
	if v := j.progress(start.Add(11 * time.Second)); v.Stalled || v.BytesPerSecond <= 0 || v.RemainingSeconds <= 0 {
		t.Fatal(v)
	}
	j.Bytes = j.Total
	if j.progress(start).State != "saving" {
		t.Fatal("premature success")
	}
	if !j.beginCommit() || j.askCancel() {
		t.Fatal("late cancellation")
	}
	j.finish(nil)
	if v := j.progress(start); v.State != "done" || v.Bytes != v.Total || v.RemainingSeconds != 0 {
		t.Fatal(v)
	}
}
func TestProgressSmallAndError(t *testing.T) {
	j, _ := demoDownload()
	defer j.cancel()
	j.Total = 0
	j.rate.record(time.Now(), 0)
	if v := j.progress(time.Now()); v.State != "saving" || v.BytesPerSecond != 0 {
		t.Fatal(v)
	}
	j.finish(errors.New("写入失败"))
	if v := j.progress(time.Now()); v.State != "error" || v.Message != "写入失败" {
		t.Fatal(v)
	}
	var meter rateMeter
	for n := 0; n < 50000; n++ {
		meter.record(time.Unix(0, int64(n)*int64(time.Millisecond)), int64(n))
	}
	if len(meter.samples) > 32 {
		t.Fatal("unbounded history")
	}
}
func TestProgressRecoveryCancel(t *testing.T) {
	j, ctx := demoDownload()
	defer j.cancel()
	j.Body = "not for status"
	tasks := fileTasks{byID: map[string]*fileJob{"job": j}, save: j}
	op := func(name string) any {
		t.Helper()
		out, err := tasks.action(request{Op: name, Job: "job"}, di.Link{}, "")
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	if raw, _ := json.Marshal(op("downloadStatus")); !strings.Contains(string(raw), "资料.bin") || strings.Contains(string(raw), j.Body) {
		t.Fatal("bad public snapshot")
	}
	if op("fileDone") != false || !j.busy() {
		t.Fatal("lost job on cleanup")
	}
	if op("fileCancel") != true || ctx.Err() == nil || j.beginCommit() {
		t.Fatal("cancel did not prevent publication")
	}
	if op("downloadStatus").(downloadView).State != "canceling" {
		t.Fatal("missing canceling")
	}
	j.finish(context.Canceled)
	if op("downloadStatus").(downloadView).State != "canceled" {
		t.Fatal("cancel became error")
	}
	if op("fileDone") != true || op("downloadStatus") != nil || len(tasks.byID) != 0 {
		t.Fatal("dismiss")
	}
}

func TestDownloadSlotAndReadCleanup(t *testing.T) {
	m := &manager{}
	if _, err := m.action(request{Op: "downloadStatus"}); err == nil {
		t.Fatal("download IPC without desktop pipe")
	}
	m.desktop = true
	if v, err := m.action(request{Op: "downloadStatus"}); err != nil || v != nil {
		t.Fatal("unexpected initial status", v, err)
	}
	save, _ := demoDownload()
	defer save.cancel()
	m.files = fileTasks{byID: map[string]*fileJob{save.ID: save}, save: save}
	if _, err := m.action(request{Op: "fileSave", Path: "NAS/a"}); err == nil || !strings.Contains(err.Error(), "已有下载") {
		t.Fatal("did not reject concurrent save", err)
	}
	for _, op := range []string{"fileCancel", "fileDone"} {
		read, ctx := demoDownload()
		read.ID = "preview"
		read.saveName = ""
		m.files.byID[read.ID] = read
		if v, err := m.action(request{Op: op, Job: read.ID}); err != nil || v != true || ctx.Err() == nil {
			t.Fatal("read not released", op, v, err)
		}
		if len(m.files.byID) != 1 || m.files.byID[save.ID] != save || m.files.save != save {
			t.Fatal("read cleanup affected save")
		}
	}
	if !save.beginCommit() {
		t.Fatal("save should still be active")
	}
	if v, err := m.action(request{Op: "fileCancel", Job: save.ID}); err != nil || v != false {
		t.Fatal("reported cancellation after commit")
	}
	save.finish(errors.New("提交失败"))
	if v, err := m.action(request{Op: "downloadStatus"}); err != nil || v.(downloadView).State != "error" {
		t.Fatal("lost real save result", v, err)
	}
}

func TestDownloadPaths(t *testing.T) {
	for _, s := range []string{"", ".", "..", "NAS/.x", "NAS/doc/../x", "/NAS/a", "NAS//a", "NAS/x\\y", "NAS/x\x00y"} {
		if validViewerPath(s) {
			t.Fatal("unsafe viewer path", s)
		}
	}
	if !validViewerPath("工作电脑 (本机)/资料/下载 #+.txt") {
		t.Fatal("ordinary file denied")
	}
	dir := t.TempDir()
	for _, dest := range []string{"relative", dir + "/../file", filepath.Join(dir, "identity"), ".secret", "/System/test"} {
		if validDownloadTarget(dest, dir) {
			t.Fatal("unsafe download target", dest)
		}
	}
}
