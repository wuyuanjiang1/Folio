package main

import (
	"database/sql"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"isletdrive.local/core/internal/identity"
	_ "modernc.org/sqlite"
)

const (
	msgUsage         = "islet-import: invalid arguments"
	msgLegacyPath    = "islet-import: invalid legacy database path"
	msgLegacyOpen    = "islet-import: cannot open legacy database"
	msgLegacyCheck   = "islet-import: legacy database check failed"
	msgLegacyAccount = "islet-import: legacy account is not eligible for import"
	msgLegacyClose   = "islet-import: cannot close legacy database"
	msgDataPath      = "islet-import: invalid target data directory"
	msgTargetCreate  = "islet-import: cannot create target database"
	msgTargetOpen    = "islet-import: cannot initialize target database"
	msgTargetImport  = "islet-import: account import failed"
	msgTargetClose   = "islet-import: cannot close target database"
	msgTargetConfig  = "islet-import: cannot create target configuration"
)

func main() {
	if msg := run(); msg != "" {
		fmt.Fprintln(os.Stderr, msg)
		os.Exit(1)
	}
}

func run() string {
	flags := flag.NewFlagSet("islet-import", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Usage = func() {}

	legacy := flags.String("legacy", "", "")
	data := flags.String("data", "", "")

	if err := flags.Parse(os.Args[1:]); err != nil ||
		flags.NArg() != 0 || *legacy == "" || *data == "" {
		return msgUsage
	}
	if !filepath.IsAbs(*legacy) {
		return msgLegacyPath
	}
	if !filepath.IsAbs(*data) {
		return msgDataPath
	}

	legacyPath := filepath.Clean(*legacy)
	dataPath := filepath.Clean(*data)

	legacyInfo, err := os.Lstat(legacyPath)
	if err != nil || legacyInfo.Mode()&os.ModeSymlink != 0 || !legacyInfo.Mode().IsRegular() {
		return msgLegacyPath
	}

	dataInfo, err := os.Lstat(dataPath)
	if err != nil || dataInfo.Mode()&os.ModeSymlink != 0 || !dataInfo.Mode().IsDir() {
		return msgDataPath
	}
	if runtime.GOOS == "linux" && dataInfo.Mode().Perm()&0077 != 0 {
		return msgDataPath
	}

	entries, err := os.ReadDir(dataPath)
	if err != nil || len(entries) != 0 {
		return msgDataPath
	}

	email, encoded, msg := readLegacy(legacyPath)
	if msg != "" {
		return msg
	}

	accountsPath := filepath.Join(dataPath, "accounts.db")
	file, err := os.OpenFile(accountsPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return msgTargetCreate
	}
	if err := file.Close(); err != nil {
		return msgTargetCreate
	}

	store, err := identity.Open(accountsPath)
	if err != nil {
		return msgTargetOpen
	}
	if err := store.ImportV4Admin(email, encoded); err != nil {
		_ = store.Close()
		return msgTargetImport
	}
	if err := store.Close(); err != nil {
		return msgTargetClose
	}

	if err := writeDevices(dataPath); err != nil {
		return msgTargetConfig
	}
	return ""
}

func readLegacy(path string) (string, string, string) {
	db, err := sql.Open("sqlite", legacyURI(path))
	if err != nil {
		return "", "", msgLegacyOpen
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	email, encoded, msg := readLegacyAccount(db)
	if closeErr := db.Close(); closeErr != nil && msg == "" {
		msg = msgLegacyClose
	}
	return email, encoded, msg
}

func legacyURI(path string) string {
	slashed := filepath.ToSlash(path)
	u := url.URL{Scheme: "file"}

	if runtime.GOOS == "windows" && strings.HasPrefix(slashed, "//") {
		host, rest, found := strings.Cut(strings.TrimPrefix(slashed, "//"), "/")
		u.Host = host
		if found {
			u.Path = "/" + rest
		}
	} else {
		if !strings.HasPrefix(slashed, "/") {
			slashed = "/" + slashed
		}
		u.Path = slashed
	}

	query := u.Query()
	query.Set("mode", "ro")
	query.Set("immutable", "1")
	u.RawQuery = query.Encode()
	return u.String()
}

func readLegacyAccount(db *sql.DB) (string, string, string) {
	rows, err := db.Query(`PRAGMA quick_check`)
	if err != nil {
		return "", "", msgLegacyCheck
	}

	checked := false
	valid := true
	for rows.Next() {
		var result sql.NullString
		if err := rows.Scan(&result); err != nil {
			valid = false
			continue
		}
		checked = true
		if !result.Valid || result.String != "ok" {
			valid = false
		}
	}
	if err := rows.Err(); err != nil {
		valid = false
	}
	if err := rows.Close(); err != nil {
		valid = false
	}
	if !checked || !valid {
		return "", "", msgLegacyCheck
	}

	var tableCount int64
	if err := db.QueryRow(`
		SELECT COUNT(*)
		FROM sqlite_schema
		WHERE type = 'table' AND name = 'users'
	`).Scan(&tableCount); err != nil || tableCount != 1 {
		return "", "", msgLegacyAccount
	}

	var total int64
	if err := db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&total); err != nil || total != 1 {
		return "", "", msgLegacyAccount
	}

	var (
		email    sql.NullString
		group    any
		status   sql.NullString
		password sql.NullString
		secret   sql.NullString
	)
	err = db.QueryRow(`
		SELECT email, group_users, status, password, two_factor_secret
		FROM users
	`).Scan(&email, &group, &status, &password, &secret)
	if err != nil {
		return "", "", msgLegacyAccount
	}

	groupUsers, ok := group.(int64)
	if !ok || groupUsers != 1 ||
		!email.Valid || strings.TrimSpace(email.String) == "" ||
		!status.Valid || status.String != "active" ||
		!password.Valid || password.String == "" ||
		(secret.Valid && secret.String != "") {
		return "", "", msgLegacyAccount
	}

	return email.String, password.String, ""
}

func writeDevices(dataPath string) error {
	config := struct {
		Cache           string   `json:"Cache"`
		IntervalSeconds int      `json:"IntervalSeconds"`
		Devices         []string `json:"Devices"`
	}{
		Cache:           filepath.Join(dataPath, "index"),
		IntervalSeconds: 300,
		Devices:         []string{},
	}

	content, err := json.Marshal(config)
	if err != nil {
		return err
	}

	file, err := os.OpenFile(
		filepath.Join(dataPath, "devices.json"),
		os.O_CREATE|os.O_WRONLY|os.O_EXCL,
		0600,
	)
	if err != nil {
		return err
	}

	written, writeErr := file.Write(content)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	if written != len(content) {
		return io.ErrShortWrite
	}
	return closeErr
}
