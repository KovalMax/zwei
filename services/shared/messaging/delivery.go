package messaging

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	sharedmessage "github.com/KovalMax/zwei/services/shared/message"
)

const (
	visibleMembershipJoin = `member.conversation_id = m.conversation_id AND member.active AND m.sequence >= member.visible_from_sequence`
	unexpiredMessage      = `(m.expires_at IS NULL OR m.expires_at > now())`
)

// DeliveryRepository checks message visibility and tracks delivery to recipient devices.
type DeliveryRepository struct {
	db  *pgxpool.Pool
	key []byte
}

func NewDeliveryRepository(db *pgxpool.Pool, encryptionSecret string) *DeliveryRepository {
	key := sha256.Sum256([]byte(encryptionSecret))
	return &DeliveryRepository{db: db, key: key[:]}
}

const pendingColumns = `m.id, m.conversation_id, m.sender_id, m.client_message_id, m.sequence, m.ciphertext, m.nonce,
		m.created_at, m.kind, m.content_type, m.mentions_ciphertext, m.mentions_nonce, m.reply_to_message_id,
		m.body_format, m.revision, m.edited_at, m.deleted_at, m.expires_at`
const pendingFrom = `
		FROM message_delivery d
		JOIN devices device ON device.id = d.device_id
		JOIN messages m ON m.id = d.message_id
		JOIN conversation_members member ON ` + visibleMembershipJoin + ` AND member.user_id = device.user_id
		WHERE d.device_id = $1 AND d.delivered_at IS NULL AND device.revoked_at IS NULL AND ` + unexpiredMessage

// PendingCursor carries the position and upper bound of a device's replay
// pass. The zero value starts a fresh pass before the oldest pending row.
type PendingCursor struct {
	Order     int64
	MessageID uuid.UUID

	upperOrder     int64
	upperMessageID uuid.UUID
}

// PendingPage reports the last examined row in Next, including on pages where
// every row was hidden or expired.
type PendingPage struct {
	IDs  []uuid.UUID
	Next PendingCursor
	Done bool
}

// PendingIDs lists candidates from the device's current replay pass.
// AdmitPending rechecks visibility and loads the latest message revision.
func (r *DeliveryRepository) PendingIDs(ctx context.Context, deviceID uuid.UUID, after PendingCursor, limit int) (PendingPage, error) {
	page := PendingPage{Next: after}
	if limit <= 0 {
		page.Done = true
		return page, nil
	}
	startOrder := after.Order
	if after == (PendingCursor{}) {
		// Migrated pending rows have negative replay positions.
		startOrder = math.MinInt64
	}

	// Capture the bound in the first page's snapshot. A message sent after a
	// concurrent writer commits behind the cursor belongs to the next pass.
	boundSQL := `SELECT queued.replay_order, queued.message_id FROM message_delivery queued
		WHERE queued.device_id = device.id AND queued.delivered_at IS NULL AND queued.replay_order IS NOT NULL
		ORDER BY queued.replay_order DESC, queued.message_id DESC
		LIMIT 1`
	args := []any{deviceID, startOrder, after.MessageID, limit}
	if after.upperOrder != 0 || after.upperMessageID != uuid.Nil {
		boundSQL = `SELECT $5::bigint AS replay_order, $6::uuid AS message_id`
		args = append(args, after.upperOrder, after.upperMessageID)
	}

	rows, err := r.db.Query(ctx, `SELECT d.replay_order, d.message_id, boundary.replay_order, boundary.message_id,
		member.user_id IS NOT NULL AND `+unexpiredMessage+`
		FROM devices device
		CROSS JOIN LATERAL (`+boundSQL+`) boundary
		CROSS JOIN LATERAL (
			SELECT queued.replay_order, queued.message_id FROM message_delivery queued
			WHERE queued.device_id = device.id AND queued.delivered_at IS NULL AND (queued.replay_order, queued.message_id) > ($2, $3)
				AND (queued.replay_order, queued.message_id) <= (boundary.replay_order, boundary.message_id)
			ORDER BY queued.replay_order, queued.message_id
			LIMIT $4
		) d
		JOIN messages m ON m.id = d.message_id
		LEFT JOIN conversation_members member ON `+visibleMembershipJoin+` AND member.user_id = device.user_id
		WHERE device.id = $1 AND device.revoked_at IS NULL
		ORDER BY d.replay_order, d.message_id`, args...)
	if err != nil {
		return PendingPage{}, err
	}
	defer rows.Close()

	examined := 0
	for rows.Next() {
		var visible bool
		if err := rows.Scan(&page.Next.Order, &page.Next.MessageID, &page.Next.upperOrder, &page.Next.upperMessageID, &visible); err != nil {
			return PendingPage{}, err
		}
		examined++
		if visible {
			page.IDs = append(page.IDs, page.Next.MessageID)
		}
	}
	if err := rows.Err(); err != nil {
		return PendingPage{}, err
	}
	page.Done = examined < limit
	return page, nil
}

// AdmitPending pins the current projection and authorization through one
// nonblocking enqueue. A false result means backpressure: release all locks
// before waiting, then call again. Missing/ineligible rows are already done.
func (r *DeliveryRepository) AdmitPending(ctx context.Context, deviceID, messageID uuid.UUID, try func(Message) bool) (bool, error) {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	row := tx.QueryRow(ctx, `SELECT `+pendingColumns+pendingFrom+`
		AND m.id=$2 FOR UPDATE OF d FOR SHARE OF device,m,member`, deviceID, messageID)
	message, err := r.scanPending(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if message.ExpiresAt != nil && !time.Now().Before(*message.ExpiresAt) {
		return true, nil
	}
	if !try(message) {
		return message.ExpiresAt != nil && !time.Now().Before(*message.ExpiresAt), nil
	}
	_, err = tx.Exec(ctx, `UPDATE message_delivery d SET delivered_at=clock_timestamp()
		FROM messages m WHERE d.device_id=$1 AND d.message_id=$2 AND m.id=d.message_id
		AND m.revision=$3 AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())`,
		deviceID, messageID, message.Revision)
	if err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

func (r *DeliveryRepository) Pending(ctx context.Context, deviceID uuid.UUID, limit int) ([]Message, error) {
	rows, err := r.db.Query(ctx, `SELECT `+pendingColumns+pendingFrom+` ORDER BY m.created_at, m.id LIMIT $2`, deviceID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Message, error) { return r.scanPending(row) })
}

func (r *DeliveryRepository) scanPending(rows pgx.Row) (Message, error) {
	var message Message
	var ciphertext, nonce, mentionsCiphertext, mentionsNonce []byte
	if err := rows.Scan(&message.ID, &message.ConversationID, &message.SenderID, &message.ClientMessageID, &message.Sequence, &ciphertext, &nonce, &message.CreatedAt, &message.Kind, &message.ContentType, &mentionsCiphertext, &mentionsNonce, &message.ReplyToMessageID, &message.BodyFormat, &message.Revision, &message.EditedAt, &message.DeletedAt, &message.ExpiresAt); err != nil {
		return Message{}, err
	}
	body, err := sharedmessage.Decrypt(r.key, ciphertext, nonce)
	if err != nil {
		return Message{}, errors.New("could not decrypt pending message")
	}
	message.Body = body
	if len(mentionsCiphertext) > 0 {
		mentionJSON, err := sharedmessage.Decrypt(r.key, mentionsCiphertext, mentionsNonce)
		if err != nil || json.Unmarshal([]byte(mentionJSON), &message.Mentions) != nil {
			return Message{}, errors.New("could not decode pending message mentions")
		}
	}
	return message, nil
}

// MessageVisibleTo authorizes the original live creation event only. A delayed
// publication after a mutation must leave delivery pending for current replay.
func (r *DeliveryRepository) MessageVisibleTo(ctx context.Context, messageID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error) {
	if len(userIDs) == 0 {
		return nil, nil
	}
	rows, err := r.db.Query(ctx, `SELECT member.user_id FROM messages m
		JOIN conversation_members member ON `+visibleMembershipJoin+`
		WHERE m.id = $1 AND m.revision = 1 AND member.user_id = ANY($2) AND `+unexpiredMessage, messageID, userIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var visible []uuid.UUID
	for rows.Next() {
		var userID uuid.UUID
		if err := rows.Scan(&userID); err != nil {
			return nil, err
		}
		visible = append(visible, userID)
	}
	return visible, rows.Err()
}

func (r *DeliveryRepository) MarkDelivered(ctx context.Context, deviceID uuid.UUID, messageIDs []uuid.UUID) error {
	if len(messageIDs) == 0 {
		return nil
	}
	// Only live, original creation events use this path. Never mark a later
	// revision delivered on the strength of the earlier visibility check.
	_, err := r.db.Exec(ctx, `WITH valid AS (
		SELECT d.message_id,m.expires_at `+pendingFrom+` AND m.id=ANY($2) AND m.revision=1
		ORDER BY m.id FOR UPDATE OF d FOR SHARE OF device,m,member
	) UPDATE message_delivery d SET delivered_at=clock_timestamp()
		FROM valid WHERE d.device_id=$1 AND d.message_id=valid.message_id
		AND (valid.expires_at IS NULL OR valid.expires_at>clock_timestamp())`, deviceID, messageIDs)
	return err
}
