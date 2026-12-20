package postgres

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/auth/internal/domain/user"
)

func (r *Repository) IdentitySettings(ctx context.Context, id uuid.UUID) (user.IdentitySettings, error) {
	var s user.IdentitySettings
	err := r.db.QueryRow(ctx, `SELECT display_name,bio,
		CASE WHEN availability='dnd' AND dnd_until<=now() THEN 'online' ELSE availability END,
		CASE WHEN dnd_until>now() THEN dnd_until END,bubble_color,chat_background FROM users WHERE id=$1`, id).
		Scan(&s.DisplayName, &s.Bio, &s.Availability, &s.Until, &s.Bubble, &s.Background)
	return s, err
}

func (r *Repository) ChangeIdentity(ctx context.Context, id uuid.UUID, c user.IdentityChange) error {
	return pgx.BeginFunc(ctx, r.db, func(tx pgx.Tx) error {
		var at time.Time
		if err := tx.QueryRow(ctx, `SELECT clock_timestamp() FROM users WHERE id=$1 FOR UPDATE`, id).Scan(&at); err != nil {
			return err
		}
		var until *time.Time
		if c.Availability != nil {
			if _, err := tx.Exec(ctx, `UPDATE quiet_periods SET ended_at=$2 WHERE user_id=$1 AND (ended_at IS NULL OR ended_at>$2)`, id, at); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM quiet_periods WHERE user_id=$1 AND ended_at < now()-interval '1 day'`, id); err != nil {
				return err
			}
			if *c.Availability == "dnd" {
				if *c.Minutes > 0 {
					expiry := at.Add(time.Duration(*c.Minutes) * time.Minute)
					until = &expiry
				}
				if _, err := tx.Exec(ctx, `INSERT INTO quiet_periods(user_id,started_at,ended_at) VALUES($1,$2,$3)`, id, at, until); err != nil {
					return err
				}
			}
		}
		_, err := tx.Exec(ctx, `UPDATE users SET display_name=COALESCE($2,display_name),bio=COALESCE($3,bio),
			availability=COALESCE($4,availability),dnd_until=CASE WHEN $4::text IS NULL THEN dnd_until ELSE $5 END,
			bubble_color=COALESCE($6,bubble_color),chat_background=COALESCE($7,chat_background),updated_at=now() WHERE id=$1`,
			id, c.DisplayName, c.Bio, c.Availability, until, c.Bubble, c.Background)
		return err
	})
}
func (r *Repository) AlertAllowed(ctx context.Context, id uuid.UUID, at time.Time) (bool, error) {
	var allowed bool
	err := r.db.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM quiet_periods WHERE user_id=$1 AND started_at<=now() AND (ended_at IS NULL OR ended_at>LEAST(now(),$2)))`, id, at).Scan(&allowed)
	return allowed, err
}
