package httpui

import (
	"errors"
	"net/http"

	"isletdrive.local/core/internal/identity"
	"isletdrive.local/core/pkg/deviceindex"
)

// Paired consoles use the same administrators and login limits, but never
// receive a session usable on the center's web API.
func (s *Server) nodeAccount(id string, req deviceindex.NodeAccountRequest) deviceindex.NodeAccountResult {
	type reply = deviceindex.NodeAccountResult
	var user identity.User
	var session string
	var err error
	switch req.Action {
	case "login":
		finish, status, _ := accountLoginGuardFor(s).enter("node/" + id)
		if finish == nil {
			return reply{Status: status}
		}
		user, session, err = s.Store.LoginNode(id, req.Name, req.Password)
		finish(err != nil)
	case "session":
		user, err = s.Store.ResolveNode(id, req.Session)
	case "logout":
		owner, _ := s.Store.ResolveNode(id, req.Session)
		if err = s.Store.LogoutNode(id, req.Session); err == nil {
			if s.copies != nil && owner.ID != 0 {
				s.copies.RevokeInvalid(accountOwner(owner.ID))
			}
			return reply{Status: http.StatusOK}
		}
	default:
		return reply{Status: http.StatusBadRequest}
	}
	if err != nil {
		if errors.Is(err, identity.ErrInvalidCredentials) || errors.Is(err, identity.ErrInvalidToken) || errors.Is(err, identity.ErrForbidden) {
			return reply{Status: http.StatusUnauthorized}
		}
		return reply{Status: http.StatusServiceUnavailable}
	}
	if !user.Admin || user.Disabled || user.ID == 0 {
		return reply{Status: http.StatusUnauthorized}
	}
	return reply{Status: http.StatusOK, Name: user.Name, Session: session}
}
