package httptransport

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/application"
	"github.com/KovalMax/zwei/services/internal/runtime"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
	"github.com/KovalMax/zwei/services/shared/pushcrypto"
)

type Handler struct {
	diagnosticsBudget clientDiagnosticsBudget
	auth              *application.Service
	admins            *application.AdminService
	sessions          *sharedauth.SessionValidator
	adminIPs          *IPAllowlist
	allowedOrigins    map[string]struct{}
	vapidPublicKey    string
	giphyAPIKey       string
}

func NewHandler(auth *application.Service, admins *application.AdminService, sessions *sharedauth.SessionValidator, adminIPs *IPAllowlist, allowedOrigins map[string]struct{}, vapidPublicKey string, giphyAPIKey ...string) *Handler {
	key := ""
	if len(giphyAPIKey) > 0 {
		key = giphyAPIKey[0]
	}
	return &Handler{auth: auth, admins: admins, sessions: sessions, adminIPs: adminIPs, allowedOrigins: allowedOrigins, vapidPublicKey: vapidPublicKey, giphyAPIKey: key}
}
func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/auth/push/vapid-public-key", h.vapidPublicKeyEndpoint)
	mux.HandleFunc("GET /api/auth/giphy-key", h.giphyKey)
	mux.HandleFunc("POST /api/auth/push-subscription", h.storePushSubscription)
	mux.HandleFunc("POST /api/auth/push-subscription/verify", h.verifyPushSubscription)
	mux.HandleFunc("DELETE /api/auth/push-subscription", h.deletePushSubscription)
	mux.HandleFunc("DELETE /api/auth/push-subscription/current", h.deleteCurrentPushSubscription)
	mux.HandleFunc("POST /api/auth/ws-ticket", h.websocketTicket)
	mux.HandleFunc("POST /api/auth/activate", h.activate)
	mux.HandleFunc("POST /api/auth/activate/reset", h.resetPassword)
	mux.HandleFunc("POST /api/auth/client-diagnostics", h.clientDiagnostics)
	mux.HandleFunc("PUT /api/admin/users/{id}/email", h.manageAccess)
	mux.HandleFunc("POST /api/admin/users/{id}/reset", h.manageAccess)
	mux.HandleFunc("GET /api/auth/me", h.me)
	mux.HandleFunc("PATCH /api/auth/me", h.updateMe)
	mux.HandleFunc("GET /api/auth/media-policy", h.mediaPolicy)
	mux.HandleFunc("GET /api/admin/users", h.adminUsers)
	mux.HandleFunc("GET /api/admin/me", h.adminMe)
	mux.HandleFunc("GET /api/admin/media-sources/giphy", h.adminGiphy)
	mux.HandleFunc("PUT /api/admin/media-sources/giphy", h.updateAdminGiphy)
	mux.HandleFunc("POST /api/admin/users/{id}/activate", h.activateUser)
	mux.HandleFunc("POST /api/admin/users/{id}/resend-activation", h.resendActivation)
	mux.HandleFunc("POST /api/admin/users/{id}/block", h.blockUser)
	mux.HandleFunc("GET /api/admin/invitations", h.adminInvitations)
	mux.HandleFunc("POST /api/admin/invitations", h.createInvitation)
	mux.HandleFunc("POST /api/admin/invitations/{id}/revoke", h.revokeInvitation)
}

type credentialsRequest struct {
	Email          string          `json:"email"`
	Password       string          `json:"password"`
	DisplayName    string          `json:"display_name"`
	DeviceID       string          `json:"device_id"`
	DeviceName     string          `json:"device_name"`
	InvitationCode string          `json:"invitation_code"`
	Mode           json.RawMessage `json:"mode"`
}
type profileUpdateRequest struct {
	DisplayName           *string `json:"display_name"`
	RetentionPeriod       *string `json:"retention_period"`
	AlertMode             *string `json:"alert_mode"`
	AutoLoadApprovedMedia *bool   `json:"auto_load_approved_media"`
}

func (h *Handler) refreshOriginAllowed(w http.ResponseWriter, r *http.Request) bool {
	origins := r.Header.Values("Origin")
	if len(origins) != 1 || origins[0] == "" || origins[0] == "null" || strings.TrimSpace(origins[0]) != origins[0] {
		errorJSON(w, http.StatusForbidden, "refresh origin not allowed")
		return false
	}
	if _, ok := h.allowedOrigins[origins[0]]; !ok {
		errorJSON(w, http.StatusForbidden, "refresh origin not allowed")
		return false
	}
	return true
}
func (h *Handler) vapidPublicKeyEndpoint(w http.ResponseWriter, _ *http.Request) {
	if h.vapidPublicKey == "" {
		errorJSON(w, http.StatusServiceUnavailable, "push is not configured")
		return
	}
	if _, err := pushcrypto.VAPIDFingerprint(h.vapidPublicKey); err != nil {
		errorJSON(w, http.StatusServiceUnavailable, "push is not configured")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]string{"public_key": h.vapidPublicKey})
}

type pushSubscriptionRequest struct {
	Endpoint       string `json:"endpoint"`
	ExpirationTime *int64 `json:"expirationTime"`
	Keys           struct {
		P256DH string `json:"p256dh"`
		Auth   string `json:"auth"`
	} `json:"keys"`
}

type deletePushSubscriptionRequest struct {
	Endpoint string `json:"endpoint"`
}

func (h *Handler) storePushSubscription(w http.ResponseWriter, r *http.Request) {
	identity, ok := h.authenticatedIdentity(w, r)
	if !ok {
		return
	}
	var request pushSubscriptionRequest
	if !decodeJSON(w, r, &request) || request.ExpirationTime != nil && *request.ExpirationTime < 0 {
		errorJSON(w, http.StatusBadRequest, "invalid push subscription")
		return
	}
	err := h.auth.StorePushSubscription(r.Context(), identity, application.PushSubscription{
		Endpoint: request.Endpoint, P256DH: request.Keys.P256DH, Auth: request.Keys.Auth,
	})
	h.pushSubscriptionError(w, err)
}

func (h *Handler) deletePushSubscription(w http.ResponseWriter, r *http.Request) {
	identity, ok := h.authenticatedIdentity(w, r)
	if !ok {
		return
	}
	var request deletePushSubscriptionRequest
	if !decodeJSON(w, r, &request) {
		errorJSON(w, http.StatusBadRequest, "invalid push subscription")
		return
	}
	h.pushSubscriptionError(w, h.auth.DeletePushSubscription(r.Context(), identity, request.Endpoint))
}

func (h *Handler) deleteCurrentPushSubscription(w http.ResponseWriter, r *http.Request) {
	identity, ok := h.authenticatedIdentity(w, r)
	if !ok {
		return
	}
	h.pushSubscriptionError(w, h.auth.DeleteCurrentPushSubscription(r.Context(), identity))
}

func (h *Handler) verifyPushSubscription(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	identity, ok := h.authenticatedIdentity(w, r)
	if !ok {
		return
	}
	var request pushSubscriptionRequest
	if !decodeJSON(w, r, &request) || request.ExpirationTime != nil && *request.ExpirationTime < 0 {
		errorJSON(w, http.StatusBadRequest, "invalid push subscription")
		return
	}
	matches, err := h.auth.VerifyPushSubscription(r.Context(), identity, application.PushSubscription{
		Endpoint: request.Endpoint, P256DH: request.Keys.P256DH, Auth: request.Keys.Auth,
	})
	if err != nil {
		h.pushSubscriptionError(w, err)
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]bool{"matches": matches})
}

func (h *Handler) pushSubscriptionError(w http.ResponseWriter, err error) {
	switch {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, application.ErrInvalidInput):
		errorJSON(w, http.StatusBadRequest, "invalid push subscription")
	case errors.Is(err, application.ErrPushSessionRevoked):
		errorJSON(w, http.StatusUnauthorized, "session revoked")
	case errors.Is(err, application.ErrPushUnavailable):
		errorJSON(w, http.StatusForbidden, "push subscriptions are not enabled")
	case errors.Is(err, application.ErrPushSubscriptionOwned):
		errorJSON(w, http.StatusConflict, "push subscription is unavailable")
	case errors.Is(err, application.ErrPushSubscriptionLimit):
		errorJSON(w, http.StatusConflict, "push subscription device limit reached")
	default:
		errorJSON(w, http.StatusInternalServerError, "could not update push subscription")
	}
}

func (h *Handler) websocketTicket(w http.ResponseWriter, r *http.Request) {
	identity, ok := h.authenticatedIdentity(w, r)
	if !ok {
		return
	}
	ticket, err := h.auth.WebSocketTicket(identity)
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not create websocket ticket")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]string{"ticket": ticket})
}

func (h *Handler) activate(w http.ResponseWriter, r *http.Request) {
	if h.admins == nil || r.URL.Query().Get("token") == "" {
		errorJSON(w, http.StatusBadRequest, "invalid activation link")
		return
	}
	if err := h.admins.VerifyActivation(r.Context(), r.URL.Query().Get("token")); err != nil {
		errorJSON(w, http.StatusBadRequest, "invalid or expired activation link")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]string{"status": "activated"})
}

func (h *Handler) me(w http.ResponseWriter, r *http.Request) {
	if !h.authHostAllowed(w, r) {
		return
	}
	userID, ok := h.userID(w, r)
	if !ok {
		return
	}
	profile, err := h.auth.Profile(r.Context(), userID)
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not load profile")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, profile)
}
func (h *Handler) updateMe(w http.ResponseWriter, r *http.Request) {
	if !h.authHostAllowed(w, r) {
		return
	}
	userID, ok := h.userID(w, r)
	if !ok {
		return
	}
	var request profileUpdateRequest
	if !decodeJSON(w, r, &request) {
		errorJSON(w, http.StatusBadRequest, "profile update is empty")
		return
	}
	profile, err := h.auth.UpdateProfile(r.Context(), userID, request.DisplayName, request.RetentionPeriod, request.AlertMode, request.AutoLoadApprovedMedia)
	if errors.Is(err, application.ErrInvalidInput) {
		errorJSON(w, http.StatusBadRequest, "invalid profile update")
		return
	}
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not update profile")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, profile)
}

func (h *Handler) giphyKey(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !h.authHostAllowed(w, r) {
		return
	}
	if _, ok := h.bearerIdentity(w, r); !ok {
		return
	}
	enabled, err := h.auth.MediaPolicy(r.Context())
	if err != nil {
		errorJSON(w, http.StatusServiceUnavailable, "GIPHY key is unavailable")
		return
	}
	if !enabled {
		errorJSON(w, http.StatusForbidden, "GIPHY is disabled")
		return
	}
	if h.giphyAPIKey == "" {
		errorJSON(w, http.StatusServiceUnavailable, "GIPHY key is unavailable")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]string{"api_key": h.giphyAPIKey})
}

func (h *Handler) mediaPolicy(w http.ResponseWriter, r *http.Request) {
	if !h.authHostAllowed(w, r) {
		return
	}
	if _, ok := h.userID(w, r); !ok {
		return
	}
	enabled, err := h.auth.MediaPolicy(r.Context())
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not load media policy")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]bool{"giphy_enabled": enabled})
}

func (h *Handler) adminGiphy(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	enabled, err := h.admins.GiphyEnabled(r.Context(), adminID)
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not load media source")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]bool{"enabled": enabled})
}

func (h *Handler) updateAdminGiphy(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	var request struct {
		Enabled *bool `json:"enabled"`
	}
	if !decodeJSON(w, r, &request) || request.Enabled == nil {
		errorJSON(w, http.StatusBadRequest, "invalid media source setting")
		return
	}
	enabled, err := h.admins.SetGiphyEnabled(r.Context(), adminID, *request.Enabled)
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not update media source")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]bool{"enabled": enabled})
}
func (h *Handler) userID(w http.ResponseWriter, r *http.Request) (uuid.UUID, bool) {
	identity, ok := h.bearerIdentity(w, r)
	return identity.UserID, ok
}

func (h *Handler) bearerIdentity(w http.ResponseWriter, r *http.Request) (sharedauth.Identity, bool) {
	identity, err := h.sessions.AuthenticateBearer(r.Context(), r.Header.Get("Authorization"))
	if err != nil {
		if errors.Is(err, sharedauth.ErrSessionUnavailable) {
			errorJSON(w, http.StatusServiceUnavailable, "session validation unavailable")
		} else {
			errorJSON(w, http.StatusUnauthorized, "invalid access token")
		}
		return sharedauth.Identity{}, false
	}
	return identity, true
}

func (h *Handler) authenticatedIdentity(w http.ResponseWriter, r *http.Request) (sharedauth.Identity, bool) {
	identity, ok := h.bearerIdentity(w, r)
	if !ok {
		return sharedauth.Identity{}, false
	}
	if identity.DeviceID == "" || identity.SessionVersion <= 0 {
		errorJSON(w, http.StatusUnauthorized, "invalid access token")
		return sharedauth.Identity{}, false
	}
	return identity, true
}

func (h *Handler) adminID(w http.ResponseWriter, r *http.Request) (uuid.UUID, bool) {
	if h.admins == nil || h.adminIPs == nil || !h.adminIPs.Allow(r) {
		errorJSON(w, http.StatusForbidden, "admin access denied")
		return uuid.Nil, false
	}
	identity, ok := h.bearerIdentity(w, r)
	if !ok {
		return uuid.Nil, false
	}
	isAdmin, err := h.admins.IsAdmin(r.Context(), identity.UserID)
	if err != nil || !isAdmin {
		errorJSON(w, http.StatusForbidden, "admin access denied")
		return uuid.Nil, false
	}
	return identity.UserID, true
}

func (h *Handler) authHostAllowed(w http.ResponseWriter, r *http.Request) bool {
	requestHost := r.Host
	if requestHost == "" || strings.TrimSpace(requestHost) != requestHost {
		errorJSON(w, http.StatusForbidden, "auth host not allowed")
		return false
	}
	host := requestHost
	if strings.Contains(requestHost, ":") {
		var port string
		var err error
		host, port, err = net.SplitHostPort(requestHost)
		if err != nil {
			errorJSON(w, http.StatusForbidden, "auth host not allowed")
			return false
		}
		if port == "" {
			errorJSON(w, http.StatusForbidden, "auth host not allowed")
			return false
		}
		for _, digit := range port {
			if digit < '0' || digit > '9' {
				errorJSON(w, http.StatusForbidden, "auth host not allowed")
				return false
			}
		}
		portNumber, err := strconv.Atoi(port)
		if err != nil || portNumber < 1 || portNumber > 65535 {
			errorJSON(w, http.StatusForbidden, "auth host not allowed")
			return false
		}
	}
	if host == "" || strings.ContainsAny(host, "/\\@") {
		errorJSON(w, http.StatusForbidden, "auth host not allowed")
		return false
	}
	switch strings.ToLower(host) {
	case "auth.localhost", "chat.localhost", "auth.chat.false.tel":
		return true
	case "kyc.localhost", "kyc.chat.false.tel":
		if h.adminIPs != nil && h.adminIPs.Allow(r) {
			return true
		}
		errorJSON(w, http.StatusForbidden, "admin access denied")
		return false
	default:
		errorJSON(w, http.StatusForbidden, "auth host not allowed")
		return false
	}
}

func (h *Handler) adminUsers(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	users, err := h.admins.ListUsers(r.Context(), adminID)
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not list users")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, users)
}

func (h *Handler) adminMe(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	runtime.WriteJSON(w, http.StatusOK, map[string]any{"id": adminID, "admin": true})
}

func (h *Handler) resetPassword(w http.ResponseWriter, r *http.Request) {
	if !h.authHostAllowed(w, r) {
		return
	}
	var input struct{ Token, Password string }
	if !decodeJSON(w, r, &input) {
		errorJSON(w, 400, "invalid request")
		return
	}
	err := h.auth.ResetPassword(r.Context(), input.Token, input.Password)
	if errors.Is(err, application.ErrInvalidInput) {
		errorJSON(w, 400, "invalid password or reset link")
		return
	}
	if err != nil {
		errorJSON(w, 503, "reset unavailable")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) manageAccess(w http.ResponseWriter, r *http.Request) {
	actor, ok := h.adminID(w, r)
	if !ok {
		return
	}
	target, err := uuid.Parse(r.PathValue("id"))
	var input struct {
		Current string `json:"current"`
		Email   string `json:"email"`
	}
	if err != nil || !decodeJSON(w, r, &input) || input.Current == "" {
		errorJSON(w, 400, "invalid account")
		return
	}
	if r.Method == http.MethodPut {
		err = h.admins.ChangeLoginEmail(r.Context(), actor, target, input.Current, input.Email)
	} else {
		if input.Email != "" {
			errorJSON(w, 400, "unexpected recipient")
			return
		}
		err = h.admins.SendReset(r.Context(), actor, target, input.Current)
	}
	switch {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, application.ErrInvalidInput):
		errorJSON(w, 400, "invalid email")
	case errors.Is(err, application.ErrEmailAlreadyRegistered):
		errorJSON(w, 409, "email unavailable")
	case errors.Is(err, application.ErrAccountChanged):
		errorJSON(w, 412, "account changed")
	case errors.Is(err, application.ErrResetCooldown):
		errorJSON(w, 429, "wait one minute")
	case errors.Is(err, application.ErrResetMail):
		errorJSON(w, 503, "delivery failed")
	default:
		h.adminError(w, err, "account update failed")
	}
}

func (h *Handler) activateUser(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	targetID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		errorJSON(w, http.StatusBadRequest, "invalid user id")
		return
	}
	if err := h.admins.ActivateUser(r.Context(), adminID, targetID); err != nil {
		h.adminError(w, err, "could not activate user")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) resendActivation(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	targetID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		errorJSON(w, http.StatusBadRequest, "invalid user id")
		return
	}
	if err := h.admins.ResendActivation(r.Context(), adminID, targetID); err != nil {
		h.adminError(w, err, "could not resend activation link")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) blockUser(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	targetID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		errorJSON(w, http.StatusBadRequest, "invalid user id")
		return
	}
	if err := h.admins.BlockUser(r.Context(), adminID, targetID); err != nil {
		h.adminError(w, err, "could not block user")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type invitationRequest struct {
	Email string `json:"email"`
}

func (h *Handler) adminInvitations(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	invitations, err := h.admins.ListInvitations(r.Context(), adminID)
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not list invitations")
		return
	}
	runtime.WriteJSON(w, http.StatusOK, invitations)
}

func (h *Handler) createInvitation(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	var request invitationRequest
	if !decodeJSON(w, r, &request) {
		errorJSON(w, http.StatusBadRequest, "invalid invitation request")
		return
	}
	code, invitation, err := h.admins.CreateInvitation(r.Context(), adminID, request.Email)
	if errors.Is(err, application.ErrInvalidInput) {
		errorJSON(w, http.StatusBadRequest, "invalid invitation request")
		return
	}
	if err != nil {
		errorJSON(w, http.StatusInternalServerError, "could not create invitation")
		return
	}
	runtime.WriteJSON(w, http.StatusCreated, map[string]any{"invitation": invitation, "code": code})
}

func (h *Handler) revokeInvitation(w http.ResponseWriter, r *http.Request) {
	adminID, ok := h.adminID(w, r)
	if !ok {
		return
	}
	invitationID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		errorJSON(w, http.StatusBadRequest, "invalid invitation id")
		return
	}
	if err := h.admins.RevokeInvitation(r.Context(), adminID, invitationID); err != nil {
		h.adminError(w, err, "could not revoke invitation")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) adminError(w http.ResponseWriter, err error, fallback string) {
	if errors.Is(err, application.ErrNotAdmin) || errors.Is(err, application.ErrAdminTarget) {
		errorJSON(w, http.StatusForbidden, "admin access denied")
		return
	}
	if errors.Is(err, pgx.ErrNoRows) {
		errorJSON(w, http.StatusNotFound, "not found")
		return
	}
	errorJSON(w, http.StatusInternalServerError, fallback)
}
func decodeJSON(w http.ResponseWriter, r *http.Request, value any) bool {
	defer r.Body.Close()
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	return decoder.Decode(value) == nil
}
func errorJSON(w http.ResponseWriter, status int, message string) {
	runtime.WriteJSON(w, status, map[string]string{"error": message})
}
