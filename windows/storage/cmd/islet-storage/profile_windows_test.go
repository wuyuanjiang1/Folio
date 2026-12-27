package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const migTestTempPrefix = ".isletdrive-migrate-"

type migTestFixture struct {
	base     string
	legacy   string
	disks    []byte
	explorer []byte
}

func migTestWrite(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatalf("创建目录失败: %v", err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatalf("写入文件失败: %v", err)
	}
}

func migTestJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("编码测试配置失败: %v", err)
	}
	return data
}

func migTestDisks(base string) map[string]any {
	return map[string]any{
		"Link": map[string]any{
			"ID":       "test-device-id",
			"Address":  "127.0.0.1:9443",
			"Secret":   strings.Repeat("a", 64),
			"Pin":      strings.Repeat("b", 43),
			"Folder":   filepath.Join(base, "remote-root"),
			"Writable": false,
		},
		"Shares": []any{
			map[string]any{
				"Path":     filepath.Join(base, "shared-folder"),
				"Label":    "测试共享",
				"Write":    true,
				"Identity": "test-share-identity",
			},
		},
		"Paused":        true,
		"SystemWriteID": "test-system-write-confirmation",
	}
}

func migTestFixtureNew(t *testing.T, explorerID string) migTestFixture {
	t.Helper()
	base := t.TempDir()
	legacy := filepath.Join(base, legacyProfileName)
	disks := migTestJSON(t, migTestDisks(base))
	explorer := migTestJSON(t, map[string]any{
		"Device":  explorerID,
		"Letter":  "X",
		"Enabled": true,
	})

	migTestWrite(t, filepath.Join(legacy, legacyDisksName), disks)
	migTestWrite(t, filepath.Join(legacy, legacyExplorer), explorer)
	migTestWrite(t, filepath.Join(legacy, "unrelated.txt"), []byte("keep-me"))
	migTestWrite(t, filepath.Join(legacy, "nested", "unrelated.bin"), []byte{0, 1, 2, 3})

	return migTestFixture{
		base:     base,
		legacy:   legacy,
		disks:    disks,
		explorer: explorer,
	}
}

func migTestSnapshot(t *testing.T, root string) map[string]string {
	t.Helper()
	files := make(map[string]string)
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			t.Fatalf("测试目录中出现非普通文件: %s", path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		files[relative] = string(data)
		return nil
	})
	if err != nil {
		t.Fatalf("读取目录快照失败: %v", err)
	}
	return files
}

func migTestAssertSameSnapshot(t *testing.T, before, after map[string]string) {
	t.Helper()
	if len(before) != len(after) {
		t.Fatalf("文件数量发生变化: 迁移前=%d 迁移后=%d", len(before), len(after))
	}
	for name, data := range before {
		if got, ok := after[name]; !ok || got != data {
			t.Fatalf("原文件被修改或删除: %s", name)
		}
	}
}

func migTestAssertNoArtifacts(t *testing.T, base string) {
	t.Helper()
	entries, err := os.ReadDir(base)
	if err != nil {
		t.Fatalf("读取基础目录失败: %v", err)
	}
	for _, entry := range entries {
		if entry.Name() == profileName || strings.HasPrefix(entry.Name(), migTestTempPrefix) {
			t.Fatalf("失败后遗留迁移产物: %s", entry.Name())
		}
	}
}

func migTestAssertFiles(t *testing.T, dir string, expected map[string][]byte) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读取配置目录失败: %v", err)
	}
	if len(entries) != len(expected) {
		t.Fatalf("配置目录文件数量错误: 得到=%d 期望=%d", len(entries), len(expected))
	}
	for _, entry := range entries {
		want, ok := expected[entry.Name()]
		if !ok {
			t.Fatalf("出现不应迁移的文件: %s", entry.Name())
		}
		if entry.IsDir() {
			t.Fatalf("迁移结果中出现目录: %s", entry.Name())
		}
		got, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			t.Fatalf("读取迁移文件失败: %v", err)
		}
		if string(got) != string(want) {
			t.Fatalf("迁移文件未逐字节保留: %s", entry.Name())
		}
	}
}

func TestPrepareProfileEmptyBase(t *testing.T) {
	base := t.TempDir()

	profile, err := prepareProfile(base)
	if err != nil {
		t.Fatalf("prepareProfile失败: %v", err)
	}
	if want := filepath.Join(base, profileName); profile != want {
		t.Fatalf("配置目录错误: 得到=%q 期望=%q", profile, want)
	}

	entries, err := os.ReadDir(profile)
	if err != nil {
		t.Fatalf("读取新配置目录失败: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("空目录迁移后应保持为空，实际有%d项", len(entries))
	}

	again, err := prepareProfile(base)
	if err != nil {
		t.Fatalf("重复运行失败: %v", err)
	}
	if again != profile {
		t.Fatalf("重复运行返回了不同目录: %q != %q", again, profile)
	}
}

func TestPrepareProfileMigratesPausedPairedConfig(t *testing.T) {
	fixture := migTestFixtureNew(t, "test-device-id")
	before := migTestSnapshot(t, fixture.legacy)

	profile, err := prepareProfile(fixture.base)
	if err != nil {
		t.Fatalf("prepareProfile失败: %v", err)
	}
	if want := filepath.Join(fixture.base, profileName); profile != want {
		t.Fatalf("配置目录错误: 得到=%q 期望=%q", profile, want)
	}

	migTestAssertFiles(t, profile, map[string][]byte{
		"shares.json":   fixture.disks,
		"explorer.json": fixture.explorer,
	})
	migTestAssertSameSnapshot(t, before, migTestSnapshot(t, fixture.legacy))

	changed := []byte(`{"changed":true}`)
	if err := os.WriteFile(filepath.Join(profile, "shares.json"), changed, 0600); err != nil {
		t.Fatalf("修改新配置失败: %v", err)
	}

	again, err := prepareProfile(fixture.base)
	if err != nil {
		t.Fatalf("重复运行失败: %v", err)
	}
	if again != profile {
		t.Fatalf("重复运行返回了不同目录: %q != %q", again, profile)
	}
	got, err := os.ReadFile(filepath.Join(profile, "shares.json"))
	if err != nil {
		t.Fatalf("读取新配置失败: %v", err)
	}
	if string(got) != string(changed) {
		t.Fatal("重复运行回滚或覆盖了已发布配置")
	}
	migTestAssertSameSnapshot(t, before, migTestSnapshot(t, fixture.legacy))
}

func TestPrepareProfileExplorerRequiresSameID(t *testing.T) {
	fixture := migTestFixtureNew(t, "another-device-id")
	before := migTestSnapshot(t, fixture.legacy)

	profile, err := prepareProfile(fixture.base)
	if err != nil {
		t.Fatalf("prepareProfile失败: %v", err)
	}

	migTestAssertFiles(t, profile, map[string][]byte{
		"shares.json": fixture.disks,
	})
	migTestAssertSameSnapshot(t, before, migTestSnapshot(t, fixture.legacy))
}

func TestPrepareProfileMigratesReadOnlyLegacyFiles(t *testing.T) {
	fixture := migTestFixtureNew(t, "test-device-id")
	paths := []string{
		filepath.Join(fixture.legacy, legacyDisksName),
		filepath.Join(fixture.legacy, legacyExplorer),
	}
	for _, path := range paths {
		if err := os.Chmod(path, 0444); err != nil {
			t.Fatalf("设置只读属性失败: %v", err)
		}
		path := path
		t.Cleanup(func() {
			_ = os.Chmod(path, 0600)
		})
	}

	before := migTestSnapshot(t, fixture.legacy)
	profile, err := prepareProfile(fixture.base)
	if err != nil {
		t.Fatalf("只读旧配置迁移失败: %v", err)
	}

	migTestAssertFiles(t, profile, map[string][]byte{
		"shares.json":   fixture.disks,
		"explorer.json": fixture.explorer,
	})
	migTestAssertSameSnapshot(t, before, migTestSnapshot(t, fixture.legacy))
}

func TestPrepareProfileRejectsBrokenLegacyConfig(t *testing.T) {
	tests := []struct {
		name  string
		build func(t *testing.T, base string) []byte
	}{
		{
			name: "malformed-json",
			build: func(t *testing.T, base string) []byte {
				return []byte(`{"Link":`)
			},
		},
		{
			name: "unknown-field",
			build: func(t *testing.T, base string) []byte {
				value := migTestDisks(base)
				value["Unknown"] = true
				return migTestJSON(t, value)
			},
		},
		{
			name: "incomplete-pair",
			build: func(t *testing.T, base string) []byte {
				value := migTestDisks(base)
				value["Link"].(map[string]any)["Secret"] = ""
				return migTestJSON(t, value)
			},
		},
		{
			name: "invalid-secret-length",
			build: func(t *testing.T, base string) []byte {
				value := migTestDisks(base)
				value["Link"].(map[string]any)["Secret"] = strings.Repeat("a", 63)
				return migTestJSON(t, value)
			},
		},
		{
			name: "invalid-pin-length",
			build: func(t *testing.T, base string) []byte {
				value := migTestDisks(base)
				value["Link"].(map[string]any)["Pin"] = strings.Repeat("b", 42)
				return migTestJSON(t, value)
			},
		},
		{
			name: "invalid-address",
			build: func(t *testing.T, base string) []byte {
				value := migTestDisks(base)
				value["Link"].(map[string]any)["Address"] = "not-an-address"
				return migTestJSON(t, value)
			},
		},
		{
			name: "relative-share-path",
			build: func(t *testing.T, base string) []byte {
				value := migTestDisks(base)
				value["Shares"].([]any)[0].(map[string]any)["Path"] = `relative\path`
				return migTestJSON(t, value)
			},
		},
		{
			name: "oversized",
			build: func(t *testing.T, base string) []byte {
				return append([]byte{'{'}, make([]byte, maxConfigSize)...)
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			base := t.TempDir()
			legacy := filepath.Join(base, legacyProfileName)
			data := test.build(t, base)
			migTestWrite(t, filepath.Join(legacy, legacyDisksName), data)
			before := migTestSnapshot(t, legacy)

			if _, err := prepareProfile(base); err == nil {
				t.Fatal("损坏配置应被拒绝")
			}

			migTestAssertNoArtifacts(t, base)
			migTestAssertSameSnapshot(t, before, migTestSnapshot(t, legacy))
		})
	}
}

func TestPrepareProfileRejectsBrokenLegacyExplorer(t *testing.T) {
	base := t.TempDir()
	legacy := filepath.Join(base, legacyProfileName)
	disks := migTestJSON(t, migTestDisks(base))
	migTestWrite(t, filepath.Join(legacy, legacyDisksName), disks)
	migTestWrite(t, filepath.Join(legacy, legacyExplorer), []byte(`{"Device":`))
	before := migTestSnapshot(t, legacy)

	if _, err := prepareProfile(base); err == nil {
		t.Fatal("损坏的探索配置应被拒绝")
	}

	migTestAssertNoArtifacts(t, base)
	migTestAssertSameSnapshot(t, before, migTestSnapshot(t, legacy))
}

func TestPrepareProfileRejectsPathConflicts(t *testing.T) {
	t.Run("new-profile-is-file", func(t *testing.T) {
		base := t.TempDir()
		conflict := filepath.Join(base, profileName)
		migTestWrite(t, conflict, []byte("conflict"))

		if _, err := prepareProfile(base); err == nil {
			t.Fatal("新配置路径为文件时应拒绝")
		}

		data, err := os.ReadFile(conflict)
		if err != nil {
			t.Fatalf("读取冲突文件失败: %v", err)
		}
		if string(data) != "conflict" {
			t.Fatal("冲突文件被修改")
		}
		entries, err := os.ReadDir(base)
		if err != nil {
			t.Fatalf("读取基础目录失败: %v", err)
		}
		if len(entries) != 1 || entries[0].Name() != profileName {
			t.Fatal("路径冲突后遗留了额外产物")
		}
	})

	t.Run("legacy-profile-is-file", func(t *testing.T) {
		base := t.TempDir()
		migTestWrite(t, filepath.Join(base, legacyProfileName), []byte("conflict"))

		if _, err := prepareProfile(base); err == nil {
			t.Fatal("旧配置路径为文件时应拒绝")
		}
		migTestAssertNoArtifacts(t, base)
	})

	t.Run("legacy-config-is-directory", func(t *testing.T) {
		base := t.TempDir()
		conflict := filepath.Join(base, legacyProfileName, legacyDisksName)
		if err := os.MkdirAll(conflict, 0700); err != nil {
			t.Fatalf("创建冲突目录失败: %v", err)
		}

		if _, err := prepareProfile(base); err == nil {
			t.Fatal("旧配置文件路径为目录时应拒绝")
		}
		migTestAssertNoArtifacts(t, base)
	})
}
