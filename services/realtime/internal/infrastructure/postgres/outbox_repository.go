package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

type ConversationCreatedEvent struct {
	ID                 uuid.UUID   `json:"-"`
	ClaimToken         uuid.UUID   `json:"-"`
	EventType          string      `json:"-"`
	ConversationID     uuid.UUID   `json:"conversation_id"`
	UserIDs            []uuid.UUID `json:"user_ids"`
	AuthorizedUserIDs  []uuid.UUID `json:"authorized_user_ids,omitempty"`
	MembershipRevision int64       `json:"membership_revision,omitempty"`
	Deleted            bool        `json:"deleted,omitempty"`
}

// ConversationOutboxClaimLease reserves an event for one worker after each claim or renewal.
const ConversationOutboxClaimLease = 30 * time.Second

// ErrConversationOutboxClaimLost means the acknowledgement matched no owned event.
var ErrConversationOutboxClaimLost = errors.New("conversation outbox claim lost")

type OutboxRepository struct{ db *pgxpool.Pool }

func NewOutboxRepository(db *pgxpool.Pool) *OutboxRepository { return &OutboxRepository{db: db} }

func (r *OutboxRepository) ClaimConversationCreated(ctx context.Context, limit int) ([]ConversationCreatedEvent, error) {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	claimToken := uuid.New()
	rows, err := tx.Query(ctx, `WITH claimable AS (
		SELECT id FROM outbox_events
		WHERE event_type IN ('conversation.created', 'group.membership.changed')
			AND processed_at IS NULL
			AND (claim_expires_at IS NULL OR claim_expires_at <= now())
		ORDER BY created_at, id
		FOR UPDATE SKIP LOCKED
		LIMIT $1
	)
	UPDATE outbox_events event
	SET claim_token = $2, claim_expires_at = now() + make_interval(secs => $3)
	FROM claimable
	WHERE event.id = claimable.id
		RETURNING event.id, event.event_type, event.payload`, limit, claimToken, ConversationOutboxClaimLease.Seconds())
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	events := make([]ConversationCreatedEvent, 0)
	for rows.Next() {
		var id uuid.UUID
		var eventType string
		var payload []byte
		if err := rows.Scan(&id, &eventType, &payload); err != nil {
			return nil, err
		}
		var event ConversationCreatedEvent
		if err := json.Unmarshal(payload, &event); err != nil {
			return nil, err
		}
		event.ID = id
		event.EventType = eventType
		event.ClaimToken = claimToken
		events = append(events, event)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return events, nil
}

// RenewClaim extends the lease if the original token still owns the event.
// An expired lease can be renewed until another worker replaces its token.
func (r *OutboxRepository) RenewClaim(ctx context.Context, event ConversationCreatedEvent) (bool, error) {
	tag, err := r.db.Exec(ctx, `UPDATE outbox_events
		SET claim_expires_at = now() + make_interval(secs => $3)
		WHERE id = $1 AND claim_token = $2 AND processed_at IS NULL`, event.ID, event.ClaimToken, ConversationOutboxClaimLease.Seconds())
	return tag.RowsAffected() == 1, err
}

func (r *OutboxRepository) MarkProcessed(ctx context.Context, event ConversationCreatedEvent) error {
	tag, err := r.db.Exec(ctx, `UPDATE outbox_events
		SET processed_at = now(), claim_token = NULL, claim_expires_at = NULL
		WHERE id = $1 AND claim_token = $2 AND processed_at IS NULL`, event.ID, event.ClaimToken)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConversationOutboxClaimLost
	}
	return nil
}

// Release returns still-owned events to the queue in one statement.
func (r *OutboxRepository) Release(ctx context.Context, events ...ConversationCreatedEvent) error {
	ids := make([]uuid.UUID, len(events))
	tokens := make([]uuid.UUID, len(events))
	for i, event := range events {
		ids[i], tokens[i] = event.ID, event.ClaimToken
	}
	_, err := r.db.Exec(ctx, `UPDATE outbox_events event
		SET claim_token = NULL, claim_expires_at = NULL
		FROM unnest($1::uuid[], $2::uuid[]) AS owned(id, claim_token)
		WHERE event.id = owned.id AND event.claim_token = owned.claim_token AND event.processed_at IS NULL`, ids, tokens)
	return err
}
