package postgres

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/chat/internal/application"
)

func (r *Repository) MessageReceipts(ctx context.Context, author, conversation, message uuid.UUID) ([]application.MemberReceipt, error) {
	// Preserve the authorized message row even when every recipient has left.
	rows, err := r.db.Query(ctx, `
		SELECT peer.user_id, u.display_name, rc.last_read_sequence >= m.sequence,
		       receipt.message_id IS NOT NULL
		FROM messages m
		JOIN conversation_members me ON me.conversation_id=m.conversation_id
		    AND me.user_id=m.sender_id AND me.active AND me.visible_from_sequence <= m.sequence
		LEFT JOIN conversation_members peer ON peer.conversation_id=m.conversation_id
		    AND peer.user_id<>m.sender_id AND peer.active AND peer.visible_from_sequence <= m.sequence
		LEFT JOIN users u ON u.id=peer.user_id
		LEFT JOIN user_read_cursors rc ON rc.conversation_id=m.conversation_id AND rc.user_id=peer.user_id
		LEFT JOIN message_receipts receipt ON receipt.message_id=m.id AND receipt.user_id=peer.user_id
		WHERE m.sender_id=$1 AND m.conversation_id=$2 AND m.id=$3 AND m.kind='user'
		    AND (m.expires_at IS NULL OR m.expires_at > now())
		ORDER BY peer.joined_at, peer.user_id`, author, conversation, message)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var members []application.MemberReceipt
	for rows.Next() {
		var id *uuid.UUID
		var name *string
		var member application.MemberReceipt
		if err := rows.Scan(&id, &name, &member.Read, &member.Delivered); err != nil {
			return nil, err
		}
		if members == nil {
			members = []application.MemberReceipt{}
		}
		if id != nil && name != nil {
			member.UserID, member.DisplayName = *id, *name
			members = append(members, member)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if members == nil {
		return nil, application.ErrReceiptUnavailable
	}
	return members, nil
}

func (r *Repository) SyncReceipts(ctx context.Context, batch application.ReceiptSync) ([]uuid.UUID, error) {
	// One snapshot for authorization, ACK and lookup. Received and authored
	// messages are disjoint, so lookup never depends on the concurrent insert.
	var delivered []uuid.UUID
	err := r.db.QueryRow(ctx, `
		WITH actor AS (
		    SELECT cm.visible_from_sequence FROM conversation_members cm
		    JOIN devices d ON d.user_id=cm.user_id AND d.id=$2 AND d.revoked_at IS NULL
		    WHERE cm.user_id=$1 AND cm.conversation_id=$3 AND cm.active
		), visible AS (
		    SELECT m.id, m.sequence, m.sender_id, m.deleted_at FROM messages m CROSS JOIN actor
		    WHERE m.conversation_id=$3 AND m.id=ANY($4::uuid[] || $5::uuid[])
		        AND m.kind='user' AND m.sequence >= actor.visible_from_sequence
		        AND (m.expires_at IS NULL OR m.expires_at > now())
		    ORDER BY m.id FOR SHARE OF m
		), ack AS (
		    INSERT INTO message_receipts(message_id,user_id)
		    SELECT id,$1 FROM visible WHERE sender_id<>$1 AND deleted_at IS NULL AND id=ANY($4)
		    ORDER BY id ON CONFLICT DO NOTHING
		)
		SELECT ARRAY(
		    SELECT m.id FROM visible m
		    WHERE m.sender_id=$1 AND m.id=ANY($5) AND EXISTS (
		        SELECT 1 FROM message_receipts receipt
		        JOIN conversation_members peer ON peer.user_id=receipt.user_id
		            AND peer.conversation_id=$3 AND peer.active AND peer.visible_from_sequence <= m.sequence
		        WHERE receipt.message_id=m.id AND peer.user_id<>$1
		    ) ORDER BY m.sequence
		) FROM actor`, batch.UserID, batch.DeviceID, batch.ConversationID, batch.Received, batch.Sent).Scan(&delivered)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, application.ErrReceiptUnavailable
	}
	return delivered, err
}
