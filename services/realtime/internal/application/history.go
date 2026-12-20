package application

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// InvitationAudience is internal to the reservation. It must never be
// serialized with a browser event or inferred from membership at expiry.
type InvitationAudience struct {
	Retention string
	Joined    map[uuid.UUID]time.Time
}

type invitationSource interface {
	InvitationAudience(context.Context, uuid.UUID, uuid.UUID) (InvitationAudience, error)
}
