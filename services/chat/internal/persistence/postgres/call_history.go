package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/chat/internal/domain/callhistory"
)

// RecordCall commits the entire audience before the source may discard a
// terminal event. Replaying a committed event never resets acknowledgement.
func (r *Repository) RecordCall(ctx context.Context, call callhistory.FinalCall) error {
	projection, err := call.Project()
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		result, err := tx.Exec(ctx, `
			INSERT INTO call_history (call_id, conversation_id, starter_id, started_at, ended_at, outcome, expires_at)
			SELECT $1, $2, $3, $4, $5, $6, $7::timestamptz
			WHERE $7::timestamptz IS NULL OR $7 > now()
			ON CONFLICT (call_id) DO NOTHING`,
			call.ID, call.ConversationID, call.StarterID, call.StartedAt, call.EndedAt, call.Outcome, projection.ExpiresAt)
		if err != nil || result.RowsAffected() == 0 {
			return err
		}
		rows := make([][]any, 0, len(projection.Entries))
		for user, entry := range projection.Entries {
			var duration *int64
			if entry.Duration != nil {
				ms := entry.Duration.Milliseconds()
				duration = &ms
			}
			rows = append(rows, []any{call.ID, user, entry.JoinedAt, entry.Invited, duration, entry.Missed})
		}
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"call_history_users"},
			[]string{"call_id", "user_id", "membership_joined_at", "invited", "duration_ms", "missed"},
			pgx.CopyFromRows(rows))
		return err
	})
}

// The statement snapshot bounds acknowledgement to existing misses at open.
// A later projection, even for an older call, remains pending.
func (r *Repository) AcknowledgeCalls(ctx context.Context, user uuid.UUID, conversation *uuid.UUID) error {
	_, err := r.db.Exec(ctx, `
		UPDATE call_history_users h SET acknowledged_at = statement_timestamp()
		FROM call_history c JOIN conversation_members m ON m.conversation_id = c.conversation_id
		WHERE h.call_id = c.call_id AND h.user_id = $1 AND h.missed AND h.acknowledged_at IS NULL
			AND m.user_id = h.user_id AND m.active AND m.joined_at = h.membership_joined_at
			AND ($2::uuid IS NULL OR c.conversation_id = $2)
			AND (c.expires_at IS NULL OR c.expires_at > statement_timestamp())`, user, conversation)
	return err
}

func (r *Repository) PurgeExpiredCalls(ctx context.Context, now time.Time) (int64, error) {
	result, err := r.db.Exec(ctx, `
		DELETE FROM call_history WHERE call_id IN (
			SELECT call_id FROM call_history WHERE expires_at <= $1
			ORDER BY expires_at, call_id LIMIT 500 FOR UPDATE SKIP LOCKED
		)`, now)
	return result.RowsAffected(), err
}

const visibleCalls = ` FROM call_history_users h
	JOIN call_history c ON c.call_id=h.call_id
	JOIN conversation_members m ON m.user_id=h.user_id AND m.conversation_id=c.conversation_id
		AND m.active AND m.joined_at=h.membership_joined_at
	JOIN conversations v ON v.id=c.conversation_id
	LEFT JOIN users peer ON peer.id=CASE WHEN v.user_low_id=$1 THEN v.user_high_id ELSE v.user_low_id END
	WHERE h.user_id=$1 AND (c.expires_at IS NULL OR c.expires_at>statement_timestamp())`

func (r *Repository) PendingCalls(ctx context.Context, user uuid.UUID) (int, error) {
	var n int
	err := r.db.QueryRow(ctx, `SELECT count(*)`+visibleCalls+` AND h.missed AND h.acknowledged_at IS NULL`, user).Scan(&n)
	return n, err
}

func (r *Repository) ListCalls(ctx context.Context, user uuid.UUID, conversation *uuid.UUID, cursor callhistory.Cursor) ([]callhistory.Item, error) {
	rows, err := r.db.Query(ctx, `SELECT c.call_id,c.conversation_id,
		CASE WHEN v.kind='group' THEN v.group_name ELSE peer.display_name END,
		v.kind='group',c.starter_id=$1,c.started_at,c.expires_at,h.duration_ms,c.outcome,h.missed`+visibleCalls+`
		AND ($2::uuid IS NULL OR c.conversation_id=$2)
		AND ($3::uuid IS NULL OR (c.started_at,c.call_id)<($4,$3))
		ORDER BY c.started_at DESC,c.call_id DESC LIMIT 26`, user, conversation, uuid.NullUUID{UUID: cursor.ID, Valid: cursor.ID != uuid.Nil}, cursor.StartedAt)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return pgx.CollectRows(rows, pgx.RowToStructByPos[callhistory.Item])
}
