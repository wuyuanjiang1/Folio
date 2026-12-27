package identity

import (
	"errors"
	"time"
)

// Store relative references only. Device labels, sizes, names of removed
// shares and access decisions are never copied from an old search response.
const librarySchema = `CREATE TABLE IF NOT EXISTS library_locations (
 id INTEGER PRIMARY KEY,
 owner TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('star','visit')),
 device TEXT NOT NULL,
 path TEXT NOT NULL,
 touched INTEGER NOT NULL,
 UNIQUE(owner,kind,device,path)
)`

var ErrFavoriteLimit = errors.New("最多可收藏 500 个位置，请先移除部分收藏")
var ErrPlaceLimit = errors.New("最多可设置 12 个常用位置，请先移除部分常用位置")

type Location struct {
	Device  string
	Path    string
	Touched time.Time
}

func (s *Store) Locations(owner string, favorites bool) ([]Location, error) {
	kind := "visit"
	if favorites {
		kind = "star"
	}
	rows, err := s.db.Query(`SELECT device,path,touched FROM library_locations WHERE owner=? AND kind=? ORDER BY touched DESC,id DESC`, owner, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []Location
	for rows.Next() {
		var ref Location
		var when int64
		if err = rows.Scan(&ref.Device, &ref.Path, &when); err != nil {
			return nil, err
		}
		ref.Touched = time.Unix(0, when).UTC()
		items = append(items, ref)
	}
	return items, rows.Err()
}

func (s *Store) SaveLocation(owner, device, path string, star bool) error {
	if owner == "" || device == "" || len(path) > 4096 {
		return ErrForbidden
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	kind := "visit"
	if star {
		kind = "star"
		var count int
		err = tx.QueryRow(`SELECT count(*) FROM library_locations WHERE owner=? AND kind='star' AND NOT (device=? AND path=?)`, owner, device, path).Scan(&count)
		if err != nil {
			return err
		}
		if count >= 500 {
			return ErrFavoriteLimit
		}
	}
	_, err = tx.Exec(`INSERT INTO library_locations(owner,kind,device,path,touched) VALUES(?,?,?,?,?)
 ON CONFLICT(owner,kind,device,path) DO UPDATE SET touched=excluded.touched`, owner, kind, device, path, time.Now().UnixNano())
	if err != nil {
		return err
	}
	if !star {
		_, err = tx.Exec(`DELETE FROM library_locations WHERE id IN (SELECT id FROM library_locations WHERE owner=? AND kind='visit' ORDER BY touched DESC,id DESC LIMIT -1 OFFSET 100)`, owner)
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) RemoveStar(owner, device, path string) error {
	_, err := s.db.Exec(`DELETE FROM library_locations WHERE owner=? AND kind='star' AND device=? AND path=?`, owner, device, path)
	return err
}
func (s *Store) ClearVisits(owner string) error {
	_, err := s.db.Exec(`DELETE FROM library_locations WHERE owner=? AND kind='visit'`, owner)
	return err
}
func (s *Store) ForgetDevice(device string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`DELETE FROM library_locations WHERE device=? OR owner=?`, device, "device/"+device); err != nil {
		return err
	}
	if _, err = tx.Exec(`DELETE FROM library_places WHERE device=? OR owner=?`, device, "device/"+device); err != nil {
		return err
	}
	return tx.Commit()
}

// RelocateLocations follows an explicit, successful rename or move. Exact
// component boundaries prevent moving "Trip 2" together with "Trip". Use
// SQLite character lengths here so multibyte directory names remain intact.
func (s *Store) RelocateLocations(device, from, dest, to string) error {
	if device == "" || from == "" {
		return ErrForbidden
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if dest == "" {
		if _, err = tx.Exec("DELETE FROM library_locations WHERE device=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')", device, from, from, from); err != nil {
			return err
		}
		if _, err = tx.Exec("DELETE FROM library_places WHERE device=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')", device, from, from, from); err != nil {
			return err
		}
		return tx.Commit()
	}
	if to == "" {
		return ErrForbidden
	}
	if _, err = tx.Exec("UPDATE OR REPLACE library_locations SET device=?,path=?||substr(path,length(?)+1) WHERE device=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')", dest, to, from, device, from, from, from); err != nil {
		return err
	}
	if device != dest {
		// A cross-device move must never retarget an inbox onto a different
		// device, even at the same relative path. Only same-device renames follow.
		_, err = tx.Exec("DELETE FROM library_places WHERE device=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')", device, from, from, from)
		return tx.Commit()
	}
	_, err = tx.Exec("UPDATE OR REPLACE library_places SET path=?||substr(path,length(?)+1),touched=? WHERE device=? AND (path=? OR substr(path,1,length(?)+1)=?||'/')", to, from, time.Now().UnixNano(), device, from, from, from)
	return tx.Commit()
}
