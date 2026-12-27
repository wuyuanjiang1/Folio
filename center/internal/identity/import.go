package identity

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"

	"golang.org/x/crypto/bcrypt"
)

var errInvalidImport = errors.New("identity: invalid admin import")

func validImportSalt(s string) bool {
	if len(s) != 32 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z') {
			return false
		}
	}
	return true
}

func parseV4(encoded string) (salt, digest string, ok bool) {
	parts := strings.Split(encoded, ":")
	if len(parts) != 2 || !validImportSalt(parts[0]) || len(parts[1]) != 64 {
		return "", "", false
	}
	for _, c := range parts[1] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return "", "", false
		}
	}
	return parts[0], parts[1], true
}

func (s *Store) ImportV4Admin(name, encoded string) error {
	if s == nil || s.db == nil {
		return errors.New("identity: store unavailable")
	}
	display, key, err := normalizeName(name)
	if err != nil || display == "" || key == "" || display != name || strings.TrimSpace(name) != name {
		return errInvalidImport
	}
	salt, digest, ok := parseV4(encoded)
	if !ok {
		return errInvalidImport
	}
	wrapped, err := bcrypt.GenerateFromPassword([]byte(digest), bcrypt.DefaultCost)
	if err != nil {
		return errors.New("identity: password wrapping failed")
	}
	result, err := s.db.Exec(`INSERT INTO users(name,name_key,password_hash,admin,disabled) SELECT ?,?,?,1,0 WHERE NOT EXISTS(SELECT 1 FROM users)`,
		display, key, "v4b:"+salt+":"+string(wrapped))
	if err != nil {
		return errors.New("identity: admin import failed")
	}
	n, err := result.RowsAffected()
	if err != nil || n != 1 {
		return errors.New("identity: admin import rejected")
	}
	return nil
}

func checkStoredPassword(stored, password string) (upgrade bool, valid bool) {
	if strings.HasPrefix(stored, "v4b:") {
		parts := strings.Split(stored, ":")
		if len(parts) != 3 || len(parts[2]) != 60 || len(password) == 0 || len(password) > 4096 {
			return false, false
		}
		if !validImportSalt(parts[1]) {
			return false, false
		}
		sum := sha256.Sum256([]byte(password + parts[1]))
		candidate := hex.EncodeToString(sum[:])
		if bcrypt.CompareHashAndPassword([]byte(parts[2]), []byte(candidate)) != nil {
			return false, false
		}
		return validatePassword(password) == nil, true
	}
	if validatePassword(password) != nil {
		return false, false
	}
	return false, bcrypt.CompareHashAndPassword([]byte(stored), []byte(password)) == nil
}
