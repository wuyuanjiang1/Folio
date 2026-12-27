package identity

import (
	"crypto/sha256"
	"encoding/hex"
	"strconv"
)

// DeliveryProof is the database lookup digest, never the session cookie.
// It cannot authenticate a request. It only lets a recovered outbox job
// re-check the original web or node session without keeping its bearer token.
func DeliveryProof(node, token string) string {
	if token == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(token))
	if node != "" {
		return hex.EncodeToString(nodeTokenHash(node, sum))
	}
	return hex.EncodeToString(sum[:])
}

func (s *Store) DeliverySession(owner, node, proof string) bool {
	if len(proof) > 130 {
		return false
	}
	digest, err := hex.DecodeString(proof)
	if err != nil || (node == "" && len(digest) != 32) {
		return false
	}
	if node != "" {
		if len(digest) != 65 {
			return false
		}
		var h [32]byte
		copy(h[:], digest[33:])
		if hex.EncodeToString(nodeTokenHash(node, h)) != proof {
			return false
		}
	}
	u, err := s.resolveByHash(digest, true)
	return err == nil && u.Admin && !u.Disabled && owner == "account/"+strconv.FormatInt(u.ID, 10)
}
