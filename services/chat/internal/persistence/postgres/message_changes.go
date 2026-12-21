package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/chat/internal/application"
	"github.com/KovalMax/zwei/services/chat/internal/domain/conversation"
	sharedmessage "github.com/KovalMax/zwei/services/shared/message"
)

func (r *Repository) MutateMessage(ctx context.Context, author, conversationID, messageID uuid.UUID, change conversation.Mutation) (conversation.Message, error) {
	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return conversation.Message{}, err
	}
	defer tx.Rollback(ctx)

	// Match send and membership lock order. Recheck membership in a fresh
	// statement after waiting, and never decrypt the old body to replace it.
	var locked uuid.UUID
	err = tx.QueryRow(ctx, `SELECT c.id FROM conversations c JOIN conversation_members cm
		ON cm.conversation_id=c.id AND cm.user_id=$1 AND cm.active
		WHERE c.id=$2 FOR UPDATE OF c`, author, conversationID).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return conversation.Message{}, conversation.ErrMessageUnavailable
	}
	if err != nil {
		return conversation.Message{}, err
	}
	var current conversation.Message
	err = tx.QueryRow(ctx, `SELECT m.kind,m.content_type,m.sequence,m.created_at,m.revision,m.deleted_at,m.expires_at
		FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
		    AND cm.user_id=m.sender_id AND cm.active AND cm.visible_from_sequence<=m.sequence
		WHERE m.sender_id=$1 AND m.conversation_id=$2 AND m.id=$3 FOR UPDATE OF m`,
		author, locked, messageID).Scan(&current.Kind, &current.ContentType, &current.Sequence, &current.CreatedAt, &current.Revision, &current.DeletedAt, &current.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return conversation.Message{}, conversation.ErrMessageUnavailable
	}
	if err != nil {
		return conversation.Message{}, err
	}

	if change.Delete {
		change.Body, change.BodyFormat, change.Mentions = "Message deleted", "", nil
	}
	ciphertext, nonce, err := sharedmessage.Encrypt(r.key, []byte(change.Body))
	if err != nil {
		return conversation.Message{}, err
	}
	var now time.Time
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return conversation.Message{}, err
	}
	if err = change.Check(current, now); err != nil {
		return conversation.Message{}, err
	}
	mentions, mentionsNonce, err := r.sealMentions(ctx, tx, author, locked, current.Sequence, change.Mentions)
	if err != nil {
		return conversation.Message{}, err
	}

	// A counter on the locked conversation makes change order commit order.
	// Do not advance timeline activity, read state, push intents or delivery.
	row := tx.QueryRow(ctx, `WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS at), counter AS (
		UPDATE conversations SET message_change_number=message_change_number+1
		WHERE id=$1 RETURNING message_change_number
	)
	UPDATE messages m SET revision=m.revision+1, change_number=counter.message_change_number,
		ciphertext=$3,nonce=$4,mentions_ciphertext=$5,mentions_nonce=$6,body_format=$7,
		edited_at=CASE WHEN $8 THEN m.edited_at ELSE instant.at END,
		deleted_at=CASE WHEN $8 THEN instant.at ELSE NULL END
	FROM counter,instant WHERE m.conversation_id=$1 AND m.id=$2
		AND instant.at < $9 AND (m.expires_at IS NULL OR instant.at < m.expires_at)
	RETURNING `+messageColumns,
		locked, messageID, ciphertext, nonce, mentions, mentionsNonce, change.BodyFormat, change.Delete, change.Deadline(current))
	result, _, err := scanMessage(row, r.key)
	if errors.Is(err, pgx.ErrNoRows) {
		// The deadline passed during mention validation. Roll back the counter.
		if current.ExpiresAt != nil && !current.ExpiresAt.After(change.Deadline(current)) {
			return conversation.Message{}, conversation.ErrMessageUnavailable
		}
		return conversation.Message{}, conversation.ErrMutationClosed
	}
	if err != nil {
		return conversation.Message{}, err
	}
	// PostgreSQL delivers NOTIFY only on commit. The change feed remains
	// authoritative when a realtime replica is disconnected.
	if _, err = tx.Exec(ctx, `SELECT pg_notify('zwei_message_changed', $1)`, messageID.String()); err != nil {
		return conversation.Message{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return conversation.Message{}, err
	}
	return result, nil
}

func (r *Repository) sealMentions(ctx context.Context, tx pgx.Tx, author, conversationID uuid.UUID, sequence int64, mentions []conversation.Mention) ([]byte, []byte, error) {
	if len(mentions) == 0 {
		return nil, nil, nil
	}
	ids := make([]uuid.UUID, 0, len(mentions))
	for _, mention := range mentions {
		ids = append(ids, mention.UserID)
	}
	var valid bool
	err := tx.QueryRow(ctx, `SELECT NOT EXISTS (
		SELECT 1 FROM unnest($1::uuid[]) AS target(id)
		WHERE NOT EXISTS (SELECT 1 FROM conversation_members cm
			WHERE cm.conversation_id=$2 AND cm.user_id=target.id AND cm.user_id<>$3
			    AND cm.active AND cm.visible_from_sequence<=$4)
	)`, ids, conversationID, author, sequence).Scan(&valid)
	if err != nil {
		return nil, nil, err
	}
	if !valid {
		return nil, nil, application.ErrInvalidMention
	}
	data, err := json.Marshal(mentions)
	if err != nil {
		return nil, nil, err
	}
	return sharedmessage.Encrypt(r.key, data)
}

const changePageSize = 50

func (r *Repository) Changes(ctx context.Context, user, conversationID uuid.UUID, after int64) (application.MessageChanges, error) {
	rows, err := r.db.Query(ctx, `SELECT `+messageColumns+` FROM messages m
		JOIN conversation_members cm ON cm.conversation_id=m.conversation_id AND cm.user_id=$1
		    AND cm.active AND cm.visible_from_sequence<=m.sequence
		WHERE m.conversation_id=$2 AND m.change_number>$3 AND m.kind='user'
		    AND (m.expires_at IS NULL OR m.expires_at>now())
		ORDER BY m.change_number LIMIT $4`, user, conversationID, after, changePageSize+1)
	if err != nil {
		return application.MessageChanges{}, err
	}
	defer rows.Close()
	page := application.MessageChanges{Messages: []conversation.Message{}, Next: after}
	for rows.Next() {
		if len(page.Messages) == changePageSize {
			page.More = true
			break
		}
		message, number, err := scanMessage(rows, r.key)
		if err != nil {
			return application.MessageChanges{}, err
		}
		page.Messages = append(page.Messages, message)
		page.Next = number
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return application.MessageChanges{}, err
	}
	if len(page.Messages) == 0 {
		var active bool
		err := r.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM conversation_members
			WHERE user_id=$1 AND conversation_id=$2 AND active)`, user, conversationID).Scan(&active)
		if err != nil {
			return application.MessageChanges{}, err
		}
		if !active {
			return application.MessageChanges{}, conversation.ErrMessageUnavailable
		}
	}
	return page, nil
}
