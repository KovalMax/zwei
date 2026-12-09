package application

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
)

func TestInvitationRegistrationRejectsPriorHeadBeforeMutation(t *testing.T) {
	service := &BrowserRegistration{}
	prior := &BrowserCredential{BrowserID: uuid.New(), Generation: uuid.New(), RefreshToken: "prior"}
	input := Credentials{Email: "user@example.test", Password: "password-123", DisplayName: "User", DeviceID: "device-123", InvitationCode: "invite"}
	if pending, result, err := service.Register(context.Background(), input, prior); !errors.Is(err, ErrInvalidInput) || pending || result.Tokens.AccessToken != "" {
		t.Fatalf("invitation replacement accepted: %v", err)
	}
}
