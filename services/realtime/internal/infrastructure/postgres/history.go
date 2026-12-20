package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/realtime/internal/application"
)

func (l *groupCallLease) InvitationAudience(ctx context.Context, conversation, starter uuid.UUID) (application.InvitationAudience, error) {
	return loadAudience(ctx, l.tx, conversation, starter)
}

func (r *PresenceRepository) InvitationAudience(ctx context.Context, conversation, starter uuid.UUID) (application.InvitationAudience, error) {
	return loadAudience(ctx, r.db, conversation, starter)
}

type audienceReader interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func loadAudience(ctx context.Context, db audienceReader, conversation, starter uuid.UUID) (application.InvitationAudience, error) {
	var a application.InvitationAudience
	rows, err := db.Query(ctx, `SELECT m.user_id,m.joined_at,u.retention_period FROM conversation_members m
		JOIN users u ON u.id=$2 WHERE m.conversation_id=$1 AND m.active`, conversation, starter)
	if err != nil {
		return a, err
	}
	defer rows.Close()
	a.Joined = make(map[uuid.UUID]time.Time)
	for rows.Next() {
		var id uuid.UUID
		var joined time.Time
		if err := rows.Scan(&id, &joined, &a.Retention); err != nil {
			return a, err
		}
		a.Joined[id] = joined
	}
	if err := rows.Err(); err != nil {
		return a, err
	}
	if _, ok := a.Joined[starter]; !ok {
		return a, application.ErrCallNotAllowed
	}
	return a, nil
}
