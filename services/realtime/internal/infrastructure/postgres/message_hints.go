package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Listen on a dedicated connection; do not hold a pooled connection while idle.
func ConsumeMessageHints(ctx context.Context, db *pgxpool.Pool, deliver func(uuid.UUID, []uuid.UUID)) error {
	conn, err := pgx.ConnectConfig(ctx, db.Config().ConnConfig)
	if err != nil {
		return err
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = conn.Close(closeCtx)
	}()
	if _, err = conn.Exec(ctx, "LISTEN zwei_message_changed"); err != nil {
		return err
	}
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			return err
		}
		id, err := uuid.Parse(n.Payload)
		if err != nil {
			continue
		}
		var conversation uuid.UUID
		var users []uuid.UUID
		err = conn.QueryRow(ctx, `SELECT m.conversation_id,array_agg(cm.user_id)
			FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
			WHERE m.id=$1 AND m.change_number IS NOT NULL AND cm.active AND cm.visible_from_sequence<=m.sequence
			AND (m.expires_at IS NULL OR m.expires_at>now()) GROUP BY m.conversation_id`, id).Scan(&conversation, &users)
		if err == pgx.ErrNoRows {
			continue
		}
		if err != nil {
			return err
		}
		deliver(conversation, users)
	}
}
