package messaging

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	sharedmessage "github.com/KovalMax/zwei/services/shared/message"
)

// Sender coordinates the durable, idempotent message-send workflow.
type Sender struct {
	db  *pgxpool.Pool
	key []byte
	now func() time.Time
}

func NewSender(db *pgxpool.Pool, encryptionSecret string) *Sender {
	key := sha256.Sum256([]byte(encryptionSecret))
	return &Sender{db: db, key: key[:], now: time.Now}
}

// Send commits a message before returning it. Duplicate client IDs return the original message only within the same conversation.
func (s *Sender) Send(ctx context.Context, request SendRequest) (Message, bool, error) {
	var ok bool
	request.Mentions, ok = NormalizeMentionOffsets(request.Body, request.Mentions)
	if !ok {
		return Message{}, false, ErrInvalidMention
	}
	request.ClientMessageID = strings.TrimSpace(request.ClientMessageID)
	request.Body = strings.TrimSpace(request.Body)
	if (request.BodyFormat != "" && request.BodyFormat != "basic_v1") || !ValidateContent(request.ContentType, request.Body, request.Mentions) {
		return Message{}, false, ErrInvalidMessage
	}
	if request.SenderID == uuid.Nil || request.ConversationID == uuid.Nil || request.ClientMessageID == "" || len(request.ClientMessageID) > 128 || request.Body == "" || len(request.Body) > 4096 {
		return Message{}, false, ErrInvalidMessage
	}
	if !ValidateMentions(request.Body, request.Mentions) {
		return Message{}, false, ErrInvalidMention
	}
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return Message{}, false, ErrUnavailable
	}
	defer tx.Rollback(ctx)

	// Membership changes serialize on the conversation row. Take the lock only
	// for a sender who is active in this statement's snapshot.
	var lockedID uuid.UUID
	err = tx.QueryRow(ctx, `SELECT c.id FROM conversations c
		JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = $1 AND m.active
		WHERE c.id = $2 FOR UPDATE OF c`, request.SenderID, request.ConversationID).Scan(&lockedID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Message{}, false, ErrConversationNotFound
	}
	if err != nil {
		return Message{}, false, ErrPersistence
	}
	// The fresh snapshot under the lock sees membership changes committed
	// while the lock statement was waiting.
	var retention string
	var visibleFrom int64
	err = tx.QueryRow(ctx, `SELECT u.retention_period, m.visible_from_sequence FROM conversation_members m
		JOIN users u ON u.id = m.user_id
		WHERE m.conversation_id = $1 AND m.user_id = $2 AND m.active`, lockedID, request.SenderID).Scan(&retention, &visibleFrom)
	if errors.Is(err, pgx.ErrNoRows) {
		return Message{}, false, ErrConversationNotFound
	}
	if err != nil {
		return Message{}, false, ErrPersistence
	}

	var result Message
	var ciphertext, nonce, mentionsCiphertext, mentionsNonce []byte
	err = tx.QueryRow(ctx, `SELECT id, conversation_id, sender_id, client_message_id, sequence, ciphertext, nonce,
		mentions_ciphertext, mentions_nonce, created_at, kind, content_type, expires_at, reply_to_message_id, body_format,
		revision, edited_at, deleted_at FROM messages WHERE sender_id = $1 AND client_message_id = $2`,
		request.SenderID, request.ClientMessageID).Scan(&result.ID, &result.ConversationID, &result.SenderID, &result.ClientMessageID,
		&result.Sequence, &ciphertext, &nonce, &mentionsCiphertext, &mentionsNonce, &result.CreatedAt, &result.Kind,
		&result.ContentType, &result.ExpiresAt, &result.ReplyToMessageID, &result.BodyFormat, &result.Revision, &result.EditedAt, &result.DeletedAt)
	if err == nil {
		if result.ConversationID != request.ConversationID {
			return Message{}, false, ErrClientMessageIDConflict
		}
		if (result.ReplyToMessageID == nil) != (request.ReplyToMessageID == nil) ||
			(result.ReplyToMessageID != nil && request.ReplyToMessageID != nil && *result.ReplyToMessageID != *request.ReplyToMessageID) {
			return Message{}, false, ErrClientMessageIDConflict
		}
		if result.Sequence < visibleFrom || (result.ExpiresAt != nil && !result.ExpiresAt.After(s.now())) {
			return Message{}, false, ErrMessageExpired
		}
		result.Body, err = sharedmessage.Decrypt(s.key, ciphertext, nonce)
		if err != nil {
			return Message{}, false, ErrPersistence
		}
		if len(mentionsCiphertext) > 0 {
			var mentionJSON string
			mentionJSON, err = sharedmessage.Decrypt(s.key, mentionsCiphertext, mentionsNonce)
			if err == nil {
				err = json.Unmarshal([]byte(mentionJSON), &result.Mentions)
			}
			if err != nil {
				return Message{}, false, ErrPersistence
			}
		}
		result.RecipientIDs, err = s.recipientIDs(ctx, tx, request.SenderID, request.ConversationID)
		if err != nil {
			return Message{}, false, ErrPersistence
		}
		if err = tx.Commit(ctx); err != nil {
			return Message{}, false, ErrPersistence
		}
		if len(result.RecipientIDs) == 1 {
			result.RecipientID = result.RecipientIDs[0]
		}
		return result, false, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Message{}, false, ErrPersistence
	}
	if request.ReplyToMessageID != nil {
		var valid bool
		err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM messages target JOIN conversation_members member ON member.conversation_id = target.conversation_id AND member.user_id = $2 AND member.active AND target.sequence >= member.visible_from_sequence WHERE target.id = $1 AND target.conversation_id = $3 AND target.kind = 'user' AND target.deleted_at IS NULL AND (target.expires_at IS NULL OR target.expires_at > $4))`, *request.ReplyToMessageID, request.SenderID, request.ConversationID, s.now()).Scan(&valid)
		if err != nil {
			return Message{}, false, ErrPersistence
		}
		if !valid {
			return Message{}, false, ErrInvalidReply
		}
	}
	var createdAt time.Time
	result.Sequence, createdAt, err = AllocateMessageSequence(ctx, tx, request.ConversationID)
	if err != nil {
		return Message{}, false, ErrPersistence
	}
	ciphertext, nonce, err = sharedmessage.Encrypt(s.key, []byte(request.Body))
	if err != nil {
		return Message{}, false, ErrPersistence
	}
	var expires *time.Time
	if retention != "forever" {
		duration, ok := map[string]time.Duration{"30d": 30 * 24 * time.Hour, "90d": 90 * 24 * time.Hour, "1y": 365 * 24 * time.Hour}[retention]
		if !ok {
			return Message{}, false, ErrPersistence
		}
		value := s.now().Add(duration)
		expires = &value
	}
	if err = tx.QueryRow(ctx, `INSERT INTO messages
		(conversation_id, sender_id, client_message_id, sequence, ciphertext, nonce, encryption_key_version, expires_at, content_type, reply_to_message_id, body_format, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, created_at, reply_to_message_id, revision, expires_at`,
		request.ConversationID, request.SenderID, request.ClientMessageID, result.Sequence, ciphertext, nonce, "v1", expires, request.ContentType, request.ReplyToMessageID, request.BodyFormat, createdAt,
	).Scan(&result.ID, &result.CreatedAt, &result.ReplyToMessageID, &result.Revision, &result.ExpiresAt); err != nil {
		return Message{}, false, ErrPersistence
	}
	if len(request.Mentions) > 0 {
		ids := MentionUserIDs(request.Mentions)
		for _, id := range ids {
			if id == request.SenderID {
				return Message{}, false, ErrInvalidMention
			}
		}
		var authorized int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND active AND user_id = ANY($2)`, request.ConversationID, ids).Scan(&authorized); err != nil {
			return Message{}, false, ErrPersistence
		}
		if authorized != len(ids) {
			return Message{}, false, ErrInvalidMention
		}
		mentionJSON, marshalErr := json.Marshal(request.Mentions)
		if marshalErr != nil {
			return Message{}, false, ErrPersistence
		}
		mentionsCiphertext, mentionsNonce, err = sharedmessage.Encrypt(s.key, mentionJSON)
		if err != nil {
			return Message{}, false, ErrPersistence
		}
		if _, err = tx.Exec(ctx, `UPDATE messages SET mentions_ciphertext = $2, mentions_nonce = $3 WHERE id = $1`, result.ID, mentionsCiphertext, mentionsNonce); err != nil {
			return Message{}, false, ErrPersistence
		}
		result.Mentions = append([]Mention(nil), request.Mentions...)
	}
	// Membership is stable under the conversation lock. Send these statements
	// in one round trip, in order, and check every result before committing.
	var batch pgx.Batch
	batch.Queue(recipientQuery, request.ConversationID, request.SenderID).Query(func(rows pgx.Rows) error {
		recipients, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		result.RecipientIDs = recipients
		return err
	})
	batch.Queue(`INSERT INTO message_delivery (message_id, device_id)
		SELECT $1, d.id FROM devices d JOIN conversation_members m ON m.user_id = d.user_id
		WHERE m.conversation_id = $2 AND m.active AND m.user_id <> $3 AND d.revoked_at IS NULL`,
		result.ID, request.ConversationID, request.SenderID)
	batch.Queue(`INSERT INTO user_read_cursors (user_id, conversation_id, last_read_sequence, unread_count)
		SELECT m.user_id, $1, m.visible_from_sequence - 1, 1 FROM conversation_members m
		WHERE m.conversation_id = $1 AND m.active AND m.user_id <> $2
		ON CONFLICT (user_id, conversation_id) DO UPDATE
		SET unread_count = user_read_cursors.unread_count + 1, updated_at = now()`, request.ConversationID, request.SenderID)
	// Push intents carry only opaque IDs. Their 24-hour window is also capped by
	// the message's retention expiry; creation is atomic with message delivery.
	batch.Queue(`INSERT INTO message_push_outbox
		(message_id, conversation_id, sender_id, recipient_id, expires_at)
		SELECT $1, $2, $3, member.user_id,
			LEAST(COALESCE($4::timestamptz, now() + interval '24 hours'), now() + interval '24 hours')
		FROM conversation_members member
		WHERE member.conversation_id = $2 AND member.active AND member.user_id <> $3
		ON CONFLICT (message_id, recipient_id, event_type) DO NOTHING`, result.ID, request.ConversationID, request.SenderID, expires)
	if err := tx.SendBatch(ctx, &batch).Close(); err != nil {
		return Message{}, false, ErrPersistence
	}
	if err = tx.Commit(ctx); err != nil {
		return Message{}, false, ErrPersistence
	}
	result.ConversationID = request.ConversationID
	result.SenderID = request.SenderID
	result.ClientMessageID = request.ClientMessageID
	result.Body = request.Body
	result.BodyFormat = request.BodyFormat
	result.Kind = "user"
	result.ContentType = request.ContentType
	if len(result.RecipientIDs) == 1 {
		result.RecipientID = result.RecipientIDs[0]
	}
	return result, true, nil
}

// AllocateMessageSequence advances the sequence and activity of a locked
// conversation. The caller must use the returned timestamp as the message's
// created_at in the same transaction. The database clock is read after the lock
// and the previous activity bounds the timestamp if the clock moves backward.
func AllocateMessageSequence(ctx context.Context, tx pgx.Tx, conversationID uuid.UUID) (int64, time.Time, error) {
	var sequence int64
	var activityAt time.Time
	err := tx.QueryRow(ctx, `UPDATE conversations
		SET next_sequence = next_sequence + 1,
			last_message_at = GREATEST(clock_timestamp(), COALESCE(last_message_at, created_at) + interval '1 microsecond')
		WHERE id = $1
		RETURNING next_sequence - 1, last_message_at`, conversationID).Scan(&sequence, &activityAt)
	return sequence, activityAt, err
}

const recipientQuery = `SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND active AND user_id <> $2`

func (s *Sender) recipientIDs(ctx context.Context, tx pgx.Tx, senderID, conversationID uuid.UUID) ([]uuid.UUID, error) {
	rows, err := tx.Query(ctx, recipientQuery, conversationID, senderID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
}
