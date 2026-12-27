package identity

import (
	"database/sql"
	"time"
)

// Place records store only relative references plus a non-secret binding of
// the device root and share layout. A changed binding invalidates the record
// so a renamed/replaced disk can never receive an old device's inbox.
// Pins belong to a single owner; inboxes are global per device (owner column
// stores the fixed scope key inboxOwnerKey so the unique index keeps at most
// one inbox per device globally).
const inboxOwnerKey = "inbox-global"
const placeSchema = `CREATE TABLE IF NOT EXISTS library_places (
 id INTEGER PRIMARY KEY,
 owner TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('pin','inbox')),
 device TEXT NOT NULL,
 path TEXT NOT NULL,
 binding TEXT NOT NULL DEFAULT '',
 touched INTEGER NOT NULL,
 UNIQUE(owner,kind,device,path)
)`

type PlaceRef struct {
	Device  string
	Path    string
	Binding string
	Touched time.Time
}

func validPlaceKind(kind string) bool { return kind == "pin" || kind == "inbox" }

func (s *Store) Places(owner, kind string) ([]PlaceRef, error) {
	if !validPlaceKind(kind) || kind == "pin" && owner == "" {
		return nil, ErrForbidden
	}
	var rows *sql.Rows
	var err error
	if kind == "inbox" {
		rows, err = s.db.Query(`SELECT device,path,binding,touched FROM library_places WHERE kind='inbox' ORDER BY touched DESC,id ASC`)
	} else {
		rows, err = s.db.Query(`SELECT device,path,binding,touched FROM library_places WHERE owner=? AND kind='pin' ORDER BY touched DESC,id DESC`, owner)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]PlaceRef, 0)
	for rows.Next() {
		var ref PlaceRef
		var when int64
		if err = rows.Scan(&ref.Device, &ref.Path, &ref.Binding, &when); err != nil {
			return nil, err
		}
		ref.Touched = time.Unix(0, when).UTC()
		items = append(items, ref)
	}
	return items, rows.Err()
}

func (s *Store) SavePlace(owner, kind, device, path, binding string) error {
	if (kind == "pin" && owner == "") || !validPlaceKind(kind) || device == "" || len(device) > 256 || len(path) > 4096 || len(binding) > 128 {
		return ErrForbidden
	}
	storeOwner := owner
	if kind == "inbox" {
		storeOwner = inboxOwnerKey
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if kind == "pin" {
		var count int
		err = tx.QueryRow(`SELECT count(*) FROM library_places WHERE owner=? AND kind='pin' AND NOT (device=? AND path=?)`, storeOwner, device, path).Scan(&count)
		if err != nil {
			return err
		}
		if count >= 12 {
			return ErrPlaceLimit
		}
	} else {
		// One default inbox directory per device, shared by all senders.
		if _, err = tx.Exec(`DELETE FROM library_places WHERE kind='inbox' AND device=?`, device); err != nil {
			return err
		}
	}
	_, err = tx.Exec(`INSERT INTO library_places(owner,kind,device,path,binding,touched) VALUES(?,?,?,?,?,?)
ON CONFLICT(owner,kind,device,path) DO UPDATE SET binding=excluded.binding,touched=excluded.touched`, storeOwner, kind, device, path, binding, time.Now().UnixNano())
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) RemovePlace(owner, kind, device, path string) error {
	if (kind == "pin" && owner == "") || !validPlaceKind(kind) || device == "" {
		return ErrForbidden
	}
	if kind == "inbox" {
		_, err := s.db.Exec(`DELETE FROM library_places WHERE kind='inbox' AND device=? AND path=?`, device, path)
		return err
	}
	_, err := s.db.Exec(`DELETE FROM library_places WHERE owner=? AND kind='pin' AND device=? AND path=?`, owner, device, path)
	return err
}

// RemovePlaceIfBinding deletes a stale entry only when nobody replaced it
// with a newer binding in the meantime.
func (s *Store) RemovePlaceIfBinding(owner, kind, device, path, binding string) error {
	if !validPlaceKind(kind) {
		return ErrForbidden
	}
	if kind == "inbox" {
		_, err := s.db.Exec(`DELETE FROM library_places WHERE kind='inbox' AND device=? AND path=? AND binding=?`, device, path, binding)
		return err
	}
	_, err := s.db.Exec(`DELETE FROM library_places WHERE owner=? AND kind='pin' AND device=? AND path=? AND binding=?`, owner, device, path, binding)
	return err
}
