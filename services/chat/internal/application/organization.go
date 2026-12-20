package application

import (
	"context"

	"github.com/google/uuid"
)

type Contact struct {
	ID          uuid.UUID
	DisplayName string
}

type Organization struct {
	Favorites, Pins, PinnedGroupIDs []uuid.UUID
	Contacts                        []Contact
}

type OrganizationStore interface {
	Organization(context.Context, uuid.UUID) (Organization, error)
	SetFavorite(context.Context, uuid.UUID, uuid.UUID, bool) error
	SetPin(context.Context, uuid.UUID, uuid.UUID, bool) error
}

type Organizer struct{ store OrganizationStore }

func NewOrganizer(store OrganizationStore) *Organizer { return &Organizer{store} }

func (o *Organizer) Get(ctx context.Context, user uuid.UUID) (Organization, error) {
	return o.store.Organization(ctx, user)
}

func (o *Organizer) Favorite(ctx context.Context, user, contact uuid.UUID, enabled bool) error {
	if user == contact || contact == uuid.Nil {
		return ErrConversationNotFound
	}
	return o.store.SetFavorite(ctx, user, contact, enabled)
}

func (o *Organizer) Pin(ctx context.Context, user, conversation uuid.UUID, enabled bool) error {
	if conversation == uuid.Nil {
		return ErrConversationNotFound
	}
	return o.store.SetPin(ctx, user, conversation, enabled)
}
