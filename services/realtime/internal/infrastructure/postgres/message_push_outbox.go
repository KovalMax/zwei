package postgres

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/realtime/internal/application/messagepush"
	"github.com/KovalMax/zwei/services/shared/pushcrypto"
)

// MessagePushIntent contains identifiers only; message content is never stored
// in the durable notification queue.
type MessagePushIntent = messagepush.Intent

// MessagePushClaimLease covers dispatch, including its retry grace period.
const MessagePushClaimLease = 45 * time.Second

const maxMessagePushMaintenanceBatch = 1000

type MessagePushOutbox struct {
	db         *pgxpool.Pool
	codec      *pushcrypto.Codec
	vapidKeyID string
}

func NewMessagePushOutbox(db *pgxpool.Pool, codec *pushcrypto.Codec, vapidKeyID ...string) *MessagePushOutbox {
	r := &MessagePushOutbox{db: db, codec: codec}
	if len(vapidKeyID) > 0 {
		r.vapidKeyID = vapidKeyID[0]
	}
	return r
}

func (r *MessagePushOutbox) Claim(ctx context.Context, limit int) ([]MessagePushIntent, error) {
	if limit < 1 || limit > 100 {
		return nil, nil
	}
	token := uuid.New()
	rows, err := r.db.Query(ctx, `WITH claimable AS (
		SELECT id FROM message_push_outbox
		WHERE processed_at IS NULL AND expires_at > now() AND attempt_count < 12
		  AND next_attempt_at <= now()
		  AND (claim_expires_at IS NULL OR claim_expires_at <= now())
		ORDER BY next_attempt_at, created_at, id
		FOR UPDATE SKIP LOCKED LIMIT $1
	)
	UPDATE message_push_outbox event
	SET claim_token = $2, claim_expires_at = now() + make_interval(secs => $3)
	FROM claimable WHERE event.id = claimable.id
	RETURNING event.id, event.message_id, event.conversation_id, event.sender_id,
	 event.recipient_id, event.expires_at, event.attempt_count, event.accepted_endpoint_fingerprints`,
		limit, token, MessagePushClaimLease.Seconds())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := make([]MessagePushIntent, 0)
	for rows.Next() {
		var event MessagePushIntent
		if err := rows.Scan(&event.ID, &event.MessageID, &event.ConversationID, &event.SenderID,
			&event.RecipientID, &event.ExpiresAt, &event.AttemptCount, &event.AcceptedEndpoints); err != nil {
			return nil, err
		}
		event.ClaimToken = token
		events = append(events, event)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return events, nil
}

// ExpirePending makes a bounded batch of expired intents terminal, including
// when dispatch is disabled. Active claims can finish before maintenance.
func (r *MessagePushOutbox) ExpirePending(ctx context.Context, limit int) (int64, error) {
	if limit < 1 || limit > maxMessagePushMaintenanceBatch {
		return 0, errors.New("invalid message push maintenance batch size")
	}
	tag, err := r.db.Exec(ctx, `WITH expired AS (
		SELECT id FROM message_push_outbox
		WHERE processed_at IS NULL AND expires_at <= now()
		  AND (claim_expires_at IS NULL OR claim_expires_at <= now())
		ORDER BY expires_at, id FOR UPDATE SKIP LOCKED LIMIT $1
	)
	UPDATE message_push_outbox event SET processed_at = now(), claim_token = NULL, claim_expires_at = NULL
	FROM expired WHERE event.id = expired.id`, limit)
	return tag.RowsAffected(), err
}

// PurgeProcessed removes only terminal outbox rows older than the retention
// period. SKIP LOCKED lets concurrent maintenance workers share the work.
func (r *MessagePushOutbox) PurgeProcessed(ctx context.Context, limit int) (int64, error) {
	if limit < 1 || limit > maxMessagePushMaintenanceBatch {
		return 0, errors.New("invalid message push maintenance batch size")
	}
	tag, err := r.db.Exec(ctx, `WITH expired AS (
		SELECT id FROM message_push_outbox
		WHERE processed_at IS NOT NULL AND processed_at < now() - interval '30 days'
		  AND (claim_token IS NULL OR claim_expires_at <= now())
		ORDER BY processed_at, id
		FOR UPDATE SKIP LOCKED
		LIMIT $1
	)
	DELETE FROM message_push_outbox event USING expired WHERE event.id = expired.id`, limit)
	return tag.RowsAffected(), err
}

// Both planning and provider attempts use the same delivery policy and
// subscription eligibility rules.
const messagePushPolicy = `WITH policy AS (
	SELECT sender.display_name,
		m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > now())
		AND recipient.alert_mode = 'notifications'
		AND NOT EXISTS (SELECT 1 FROM quiet_periods q WHERE q.user_id=$2 AND q.started_at<=now()
			AND (q.ended_at IS NULL OR q.ended_at>m.created_at))
		AND $5::timestamptz > now()
		AND EXISTS (SELECT 1 FROM conversation_members member
			WHERE member.conversation_id = m.conversation_id AND member.user_id = $2
			  AND member.active AND m.sequence >= member.visible_from_sequence) AS eligible
	FROM messages m JOIN users sender ON sender.id = m.sender_id
	JOIN users recipient ON recipient.id = $2
	WHERE m.id = $1 AND m.conversation_id = $3 AND m.sender_id = $4
)`

const messagePushSubscriptions = `FROM push_subscriptions s
	JOIN devices d ON d.id = s.device_id AND d.user_id = s.user_id
	WHERE policy.eligible AND s.user_id = $2 AND d.revoked_at IS NULL AND s.vapid_key_id = $6`

// Targets lists eligible subscription identities and fingerprints. Planning
// does not read or open the stored credentials.
func (r *MessagePushOutbox) Targets(ctx context.Context, event messagepush.Intent) ([]messagepush.Target, bool, error) {
	rows, err := r.db.Query(ctx, messagePushPolicy+`
	SELECT policy.eligible, target.id, target.endpoint_fingerprint
	FROM policy LEFT JOIN LATERAL (
		SELECT s.id, s.endpoint_fingerprint, s.created_at
		`+messagePushSubscriptions+`
	) target ON true
	ORDER BY target.created_at, target.id`,
		event.MessageID, event.RecipientID, event.ConversationID, event.SenderID, event.ExpiresAt, r.vapidKeyID)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	var eligible, foundIntent bool
	var targets []messagepush.Target
	for rows.Next() {
		var id uuid.NullUUID
		var fingerprint []byte
		if err := rows.Scan(&eligible, &id, &fingerprint); err != nil {
			return nil, false, err
		}
		foundIntent = true
		if id.Valid {
			targets = append(targets, messagepush.Target{SubscriptionID: id.UUID, Fingerprint: fingerprint})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if !foundIntent {
		return nil, false, messagepush.ErrIntentGone
	}
	return targets, eligible, nil
}

// ResolveTarget rechecks delivery policy and the named subscription in one
// read immediately before a provider attempt. Only that subscription is
// decrypted, using its current credentials and fingerprint.
func (r *MessagePushOutbox) ResolveTarget(ctx context.Context, event messagepush.Intent, subscriptionID uuid.UUID) (messagepush.Attempt, error) {
	var attempt messagepush.Attempt
	var targetID uuid.NullUUID
	var version *string
	var encrypted, fingerprint []byte
	err := r.db.QueryRow(ctx, messagePushPolicy+`
	SELECT policy.display_name, policy.eligible,
		target.id, target.encryption_version, target.encrypted_subscription, target.endpoint_fingerprint
	FROM policy LEFT JOIN LATERAL (
		SELECT s.id, s.encryption_version, s.encrypted_subscription, s.endpoint_fingerprint
		`+messagePushSubscriptions+` AND s.id = $7
	) target ON true`,
		event.MessageID, event.RecipientID, event.ConversationID, event.SenderID, event.ExpiresAt, r.vapidKeyID, subscriptionID).
		Scan(&attempt.SenderName, &attempt.Eligible, &targetID, &version, &encrypted, &fingerprint)
	if errors.Is(err, pgx.ErrNoRows) {
		return messagepush.Attempt{}, messagepush.ErrIntentGone
	}
	if err != nil {
		return messagepush.Attempt{}, err
	}
	if !targetID.Valid || version == nil {
		return attempt, nil
	}
	if r.codec == nil {
		return messagepush.Attempt{}, errors.New("push subscription codec unavailable")
	}
	decrypted, err := r.codec.Open(*version, encrypted)
	if err != nil {
		return messagepush.Attempt{}, err
	}
	attempt.Found = true
	attempt.Subscription = messagepush.Subscription{
		ID: targetID.UUID, Endpoint: decrypted.Endpoint, P256DH: decrypted.P256DH, Auth: decrypted.Auth, Fingerprint: fingerprint,
	}
	return attempt, nil
}

// RecordAccepted saves an endpoint's acceptance before dispatch attempts the
// next target. Only the current claim can change the pending intent.
func (r *MessagePushOutbox) RecordAccepted(ctx context.Context, event messagepush.Intent, fingerprint []byte) error {
	tag, err := r.db.Exec(ctx, `UPDATE message_push_outbox
		SET accepted_endpoint_fingerprints = CASE
			WHEN COALESCE(octet_length($3::bytea), 0) = 0 OR $3 = ANY(accepted_endpoint_fingerprints)
				THEN accepted_endpoint_fingerprints
			ELSE array_append(accepted_endpoint_fingerprints, $3)
		END
		WHERE id = $1 AND claim_token = $2 AND processed_at IS NULL`, event.ID, event.ClaimToken, fingerprint)
	if err != nil || tag.RowsAffected() == 1 {
		return err
	}
	// Check again after the update, which may have waited for a delete.
	var exists bool
	if err := r.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM message_push_outbox WHERE id = $1)`, event.ID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return messagepush.ErrIntentGone
	}
	return messagepush.ErrClaimLost
}

func (r *MessagePushOutbox) DeleteSubscription(ctx context.Context, id uuid.UUID, fingerprint []byte) error {
	_, err := r.db.Exec(ctx, `DELETE FROM push_subscriptions WHERE id = $1 AND endpoint_fingerprint = $2`, id, fingerprint)
	return err
}

func (r *MessagePushOutbox) Complete(ctx context.Context, event messagepush.Intent) error {
	_, err := r.db.Exec(ctx, `UPDATE message_push_outbox SET processed_at = now(), claim_token = NULL, claim_expires_at = NULL
		WHERE id = $1 AND claim_token = $2 AND processed_at IS NULL`, event.ID, event.ClaimToken)
	return err
}

// Retry releases only the current claim, and permanently completes work at its
// bounded attempt or expiry limit. It also merges accepted fingerprints in case
// an earlier RecordAccepted write failed.
func (r *MessagePushOutbox) Retry(ctx context.Context, event messagepush.Intent) error {
	_, err := r.db.Exec(ctx, `UPDATE message_push_outbox
		SET attempt_count = attempt_count + 1,
		    processed_at = CASE WHEN attempt_count + 1 >= 12 OR expires_at <= now() THEN now() ELSE NULL END,
		    next_attempt_at = LEAST(expires_at, now() + LEAST(interval '1 hour', interval '5 seconds' * power(2, LEAST(attempt_count, 9)))),
		    accepted_endpoint_fingerprints = (
		        SELECT array_agg(DISTINCT fingerprint)
		        FROM unnest(accepted_endpoint_fingerprints || $3::bytea[]) AS accepted(fingerprint)
		        WHERE octet_length(fingerprint) > 0
		    ),
		    claim_token = NULL, claim_expires_at = NULL
		WHERE id = $1 AND claim_token = $2 AND processed_at IS NULL`, event.ID, event.ClaimToken, event.AcceptedEndpoints)
	return err
}

func (r *MessagePushOutbox) Drop(ctx context.Context, event messagepush.Intent) error {
	return r.Complete(ctx, event)
}
