package messaging

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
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

func (r *DeliveryRepository) Pending(ctx context.Context, deviceID uuid.UUID, limit int) ([]Message, error) {
	// Delivery rows are created at send time, but group membership and history
	// visibility can change before a device reconnects. Re-check the current
	// authoritative membership here so an old pending row cannot disclose a
	// message to a removed member (or one from before a later rejoin).
	rows, err := r.db.Query(ctx, `SELECT m.id, m.conversation_id, m.sender_id, m.client_message_id, m.sequence, m.ciphertext, m.nonce, m.created_at, m.kind, m.content_type, m.mentions_ciphertext, m.mentions_nonce, m.reply_to_message_id, m.body_format
		FROM message_delivery d
		JOIN devices device ON device.id = d.device_id
		JOIN messages m ON m.id = d.message_id
		JOIN conversation_members member ON `+visibleMembershipJoin+` AND member.user_id = device.user_id
		WHERE d.device_id = $1 AND d.delivered_at IS NULL AND device.revoked_at IS NULL AND `+unexpiredMessage+`
		ORDER BY m.created_at, m.id LIMIT $2`, deviceID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	messages := make([]Message, 0)
	for rows.Next() {
		var message Message
		var ciphertext, nonce, mentionsCiphertext, mentionsNonce []byte
		if err := rows.Scan(&message.ID, &message.ConversationID, &message.SenderID, &message.ClientMessageID, &message.Sequence, &ciphertext, &nonce, &message.CreatedAt, &message.Kind, &message.ContentType, &mentionsCiphertext, &mentionsNonce, &message.ReplyToMessageID, &message.BodyFormat); err != nil {
			return nil, err
		}
		body, err := sharedmessage.Decrypt(r.key, ciphertext, nonce)
		if err != nil {
			return nil, errors.New("could not decrypt pending message")
		}
		message.Body = body
		if len(mentionsCiphertext) > 0 {
			mentionJSON, err := sharedmessage.Decrypt(r.key, mentionsCiphertext, mentionsNonce)
			if err != nil || json.Unmarshal([]byte(mentionJSON), &message.Mentions) != nil {
				return nil, errors.New("could not decode pending message mentions")
			}
		}
		messages = append(messages, message)
	}
	return messages, rows.Err()
}

// MessageVisibleTo returns the candidate users allowed to see the persisted
// message under the same membership and expiry rules as pending replay.
func (r *DeliveryRepository) MessageVisibleTo(ctx context.Context, messageID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error) {
	if len(userIDs) == 0 {
		return nil, nil
	}
	rows, err := r.db.Query(ctx, `SELECT member.user_id FROM messages m
		JOIN conversation_members member ON `+visibleMembershipJoin+`
		WHERE m.id = $1 AND member.user_id = ANY($2) AND `+unexpiredMessage, messageID, userIDs)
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
	_, err := r.db.Exec(ctx, `UPDATE message_delivery SET delivered_at = now() WHERE device_id = $1 AND message_id = ANY($2) AND delivered_at IS NULL`, deviceID, messageIDs)
	return err
}
