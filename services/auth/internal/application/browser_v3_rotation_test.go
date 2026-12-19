package application

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

func TestBrowserV3RotateFencesOnlyDefinitiveRejections(t *testing.T) {
	scope := BrowserCookieScope{ID: uuid.New()}
	request := BrowserCookieRequest{ID: uuid.New(), Browser: uuid.New(), Generation: uuid.New(),
		Purpose: BrowserCookieRotation, PriorProofHash: [32]byte{1}}
	unknown := errors.New("temporary ledger failure")
	for _, test := range []struct {
		name           string
		rotation, void error
		want           error
		shouldVoid     bool
	}{
		{"refused proof", ErrRefreshToken, nil, ErrRefreshToken, true},
		{"failed void", ErrRefreshToken, unknown, unknown, true},
		{"ambiguous rotation", unknown, nil, unknown, false},
		{"conflicting reservation", ErrBrowserCookieReservation, nil, ErrBrowserCookieReservation, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			voided := false
			repo := &testRotationRepository{rotationErr: test.rotation, void: func(s BrowserCookieScope, q BrowserCookieRequest) error {
				if voided || s != scope || q != request {
					t.Fatal("void must target exactly the refused reservation")
				}
				voided = true
				return test.void
			}}
			sessions := NewBrowserV3Sessions(repo, nil, nil, time.Minute, time.Hour, nil)
			_, err := sessions.Rotate(t.Context(), scope, request)
			if voided != test.shouldVoid || !errors.Is(err, test.want) {
				t.Fatalf("voided=%t, want %t; error=%v, want %v", voided, test.shouldVoid, err, test.want)
			}
		})
	}
}

type testRotationRepository struct {
	BrowserV3SessionRepository
	rotationErr error
	void        func(BrowserCookieScope, BrowserCookieRequest) error
}

func (r *testRotationRepository) RotateBrowserV3Session(context.Context, BrowserCookieScope, BrowserCookieRequest, BrowserV3Issue, func(user.Session) error) error {
	return r.rotationErr
}

func (r *testRotationRepository) VoidBrowserCookieReservation(_ context.Context, scope BrowserCookieScope, request BrowserCookieRequest) error {
	return r.void(scope, request)
}
