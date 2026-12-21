package postgres

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strconv"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	sharedmessage "github.com/KovalMax/zwei/services/shared/message"
)

type HistoryRepository struct {
	db  *pgxpool.Pool
	key []byte
}

type HistorySnapshot struct {
	Watermark int64           `json:"change_watermark"`
	Cursors   json.RawMessage `json:"peer_read_cursors"`
}

// Sample before List: concurrent mutations may be returned twice, never skipped.
func (r *Repository) HistorySnapshot(ctx context.Context, user, conversation uuid.UUID) (*HistorySnapshot, error) {
	var s HistorySnapshot
	err := r.db.QueryRow(ctx, `SELECT c.message_change_number, COALESCE((
		SELECT jsonb_agg(jsonb_build_object('user_id',peer.user_id,'sequence',rc.last_read_sequence,
			'visible_from_sequence',peer.visible_from_sequence))
		FROM conversation_members peer JOIN user_read_cursors rc USING(conversation_id,user_id)
		WHERE peer.conversation_id=c.id AND peer.active AND peer.user_id<>$1
		AND rc.last_read_sequence >= me.visible_from_sequence
	), '[]'::jsonb)
	FROM conversations c JOIN conversation_members me ON me.conversation_id=c.id
	WHERE c.id=$2 AND me.user_id=$1 AND me.active`, user, conversation).Scan(&s.Watermark, &s.Cursors)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	return &s, err
}

func NewHistoryRepository(db *pgxpool.Pool, encryptionSecret string) *HistoryRepository {
	key := sha256.Sum256([]byte(encryptionSecret))
	return &HistoryRepository{db: db, key: key[:]}
}

const messageColumns = `m.id, m.conversation_id, m.sender_id, m.client_message_id, m.sequence, m.ciphertext, m.nonce,
	m.created_at, m.kind, m.content_type, m.mentions_ciphertext, m.mentions_nonce, m.reply_to_message_id,
	m.body_format, m.revision, m.edited_at, m.deleted_at, m.expires_at, COALESCE(m.change_number, 0)`

func (r *HistoryRepository) List(ctx context.Context, userID, conversationID uuid.UUID, before int64, limit int) ([]conversation.Message, string, error) {
	query := `SELECT ` + messageColumns + ` FROM (SELECT conversation_id, visible_from_sequence FROM conversation_members WHERE conversation_id = $2 AND user_id = $1 AND active) member CROSS JOIN LATERAL (SELECT * FROM messages WHERE conversation_id = member.conversation_id AND sequence >= member.visible_from_sequence`
	args := []any{userID, conversationID}
	if before > 0 {
		query += ` AND sequence < $3`
		args = append(args, before)
	}
	limitArgument := len(args) + 1
	query += ` AND (expires_at IS NULL OR expires_at > now()) ORDER BY sequence DESC LIMIT $` + strconv.Itoa(limitArgument) + `) m ORDER BY m.sequence DESC`
	args = append(args, limit+1)
	rows, err := r.db.Query(ctx, query, args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	messages := make([]conversation.Message, 0, limit)
	for rows.Next() {
		message, _, err := scanMessage(rows, r.key)
		if err != nil {
			return nil, "", err
		}
		messages = append(messages, message)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	rows.Close()
	if len(messages) == 0 {
		var member bool
		if err := r.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 AND active)`, conversationID, userID).Scan(&member); err != nil {
			return nil, "", err
		}
		if !member {
			return nil, "", ErrNotFound
		}
	}
	nextCursor := ""
	if len(messages) > limit {
		nextCursor = strconv.FormatInt(messages[limit-1].Sequence, 10)
		messages = messages[:limit]
	}
	return messages, nextCursor, nil
}

// Get returns only a currently visible, unexpired message to an active member.
func (r *HistoryRepository) Get(ctx context.Context, userID, conversationID, messageID uuid.UUID) (conversation.Message, error) {
	row := r.db.QueryRow(ctx, `SELECT `+messageColumns+` FROM messages m
		JOIN conversation_members member ON member.conversation_id = m.conversation_id AND member.user_id = $1
		AND member.active AND m.sequence >= member.visible_from_sequence
		WHERE m.conversation_id = $2 AND m.id = $3 AND (m.expires_at IS NULL OR m.expires_at > now())`, userID, conversationID, messageID)
	message, _, err := scanMessage(row, r.key)
	if errors.Is(err, pgx.ErrNoRows) {
		return conversation.Message{}, ErrNotFound
	}
	return message, err
}

func scanMessage(row pgx.Row, key []byte) (conversation.Message, int64, error) {
	var message conversation.Message
	var change int64
	var ciphertext, nonce, mentionsCiphertext, mentionsNonce []byte
	err := row.Scan(&message.ID, &message.ConversationID, &message.SenderID, &message.ClientMessageID, &message.Sequence,
		&ciphertext, &nonce, &message.CreatedAt, &message.Kind, &message.ContentType, &mentionsCiphertext, &mentionsNonce,
		&message.ReplyToMessageID, &message.BodyFormat, &message.Revision, &message.EditedAt, &message.DeletedAt, &message.ExpiresAt, &change)
	if err != nil {
		return conversation.Message{}, 0, err
	}
	message.Body, err = sharedmessage.Decrypt(key, ciphertext, nonce)
	if err != nil {
		return conversation.Message{}, 0, errors.New("could not decrypt history")
	}
	if len(mentionsCiphertext) > 0 {
		value, err := sharedmessage.Decrypt(key, mentionsCiphertext, mentionsNonce)
		if err != nil || json.Unmarshal([]byte(value), &message.Mentions) != nil {
			return conversation.Message{}, 0, errors.New("could not decode history mentions")
		}
	}
	return message, change, nil
}
