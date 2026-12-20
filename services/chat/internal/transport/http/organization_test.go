package httptransport

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	sharedauth "github.com/KovalMax/zwei/services/shared/auth"
)

type organizationFake struct {
	user, contact, group uuid.UUID
	favorite, pinned     bool
}

func (f *organizationFake) Organization(_ context.Context, user uuid.UUID) (application.Organization, error) {
	if user != f.user {
		return application.Organization{}, application.ErrConversationNotFound
	}
	return application.Organization{
		Favorites: []uuid.UUID{f.contact}, Pins: []uuid.UUID{f.group}, PinnedGroupIDs: []uuid.UUID{f.group},
		Contacts: []application.Contact{{ID: f.contact, DisplayName: "Peer"}},
	}, nil
}
func (f *organizationFake) SetFavorite(_ context.Context, user, id uuid.UUID, on bool) error {
	if user != f.user || id != f.contact {
		return application.ErrConversationNotFound
	}
	f.favorite = on
	return nil
}
func (f *organizationFake) SetPin(_ context.Context, user, id uuid.UUID, on bool) error {
	if user != f.user || id != f.group {
		return application.ErrConversationNotFound
	}
	f.pinned = on
	return nil
}

func TestOrganizationRoutes(t *testing.T) {
	const secret = "0123456789abcdef0123456789abcdef"
	store := &organizationFake{user: uuid.New(), contact: uuid.New(), group: uuid.New()}
	h := &Handler{organizer: application.NewOrganizer(store), limiter: &testRequestLimiter{allowed: true}, sessions: sharedauth.NewSessionValidator(rateLimitSessionReader{}, []byte(secret))}
	mux := http.NewServeMux()
	h.Register(mux)
	const base = "/api/chat/organization"
	request := func(method, path string, auth bool, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := authenticatedGroupRequest(t, secret, store.user, base+path)
		req.Method = method
		if !auth {
			req.Header.Del("Authorization")
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if auth {
			bucket := application.RateBucketOrganizationChange
			if method == "GET" {
				bucket = application.RateBucketOrganization
			}
			if got := h.limiter.(*testRequestLimiter).bucket; got != bucket {
				t.Fatalf("%s used %q instead of %q", method, got, bucket)
			}
		}
		if rec.Code != want {
			t.Fatalf("%s %s got %d want %d", method, path, rec.Code, want)
		}
		return rec
	}
	request("GET", "", false, 401)
	request("PUT", "/pins/"+store.group.String(), false, 401)
	request("PUT", "/pins/bad", true, 400)
	request("PUT", "/favorites/"+store.user.String(), true, 404)
	request("DELETE", "/pins/"+uuid.NewString(), true, 404)
	for _, method := range []string{"PUT", "DELETE"} {
		request(method, "/pins/"+store.group.String(), true, 204)
		request(method, "/favorites/"+store.contact.String(), true, 204)
		if store.pinned != (method == "PUT") || store.favorite != store.pinned {
			t.Fatal("wrong preference operation")
		}
	}
	rec := request("GET", "", true, 200)
	var body struct {
		Favorites, Pins []string
		Groups          []string `json:"pinned_group_ids"`
		Contacts        []map[string]string
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if rec.Header().Get("Cache-Control") != "private, no-store" || len(body.Groups) != 1 || body.Groups[0] != store.group.String() ||
		len(body.Pins) != 1 || body.Pins[0] != body.Groups[0] || len(body.Favorites) != 1 || body.Favorites[0] != store.contact.String() ||
		len(body.Contacts) != 1 || body.Contacts[0]["id"] != body.Favorites[0] || body.Contacts[0]["display_name"] != "Peer" {
		t.Fatal("wrong organization response")
	}
	if _, disclosed := body.Contacts[0]["email"]; disclosed || len(body.Contacts[0]) != 2 {
		t.Fatal("organization contacts must expose only id and display_name, including for group-only peers")
	}
}
