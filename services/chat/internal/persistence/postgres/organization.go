package postgres

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/KovalMax/zwei/services/chat/internal/application"
)

func (r *Repository) Organization(ctx context.Context, user uuid.UUID) (application.Organization, error) {
	o := application.Organization{Favorites: []uuid.UUID{}, Pins: []uuid.UUID{}, PinnedGroupIDs: []uuid.UUID{}}
	tx, err := r.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return o, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `
		SELECT u.id,u.display_name,f.position IS NOT NULL
		FROM (
			SELECT DISTINCT peer.user_id
			FROM conversation_members me JOIN conversation_members peer USING (conversation_id)
			WHERE me.user_id=$1 AND peer.user_id<>$1 AND me.active AND peer.active
		) contacts JOIN users u ON u.id=contacts.user_id
		LEFT JOIN favorite_people f ON f.user_id=$1 AND f.contact_id=u.id
		ORDER BY f.position DESC NULLS LAST,u.display_name,u.id`, user)
	if err != nil {
		return o, err
	}
	o.Contacts, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (application.Contact, error) {
		var c application.Contact
		var favorite bool
		err := row.Scan(&c.ID, &c.DisplayName, &favorite)
		if favorite {
			o.Favorites = append(o.Favorites, c.ID)
		}
		return c, err
	})
	if err != nil {
		return o, err
	}
	rows, err = tx.Query(ctx, `
		SELECT c.id,c.kind='group'
		FROM conversation_pins p JOIN conversations c ON c.id=p.conversation_id
		JOIN conversation_members m USING (conversation_id,user_id)
		LEFT JOIN conversation_archives a USING (conversation_id,user_id)
		WHERE p.user_id=$1 AND m.active AND a.user_id IS NULL ORDER BY p.position DESC`, user)
	if err != nil {
		return o, err
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var group bool
		if err := rows.Scan(&id, &group); err != nil {
			return o, err
		}
		o.Pins = append(o.Pins, id)
		if group {
			o.PinnedGroupIDs = append(o.PinnedGroupIDs, id)
		}
	}
	if err := rows.Err(); err != nil {
		return o, err
	}
	return o, tx.Commit(ctx)
}

func (r *Repository) SetFavorite(ctx context.Context, user, contact uuid.UUID, enabled bool) error {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Hold one shared membership pair through commit, including against group deletion.
	var shared uuid.UUID
	err = tx.QueryRow(ctx, `SELECT me.conversation_id FROM conversation_members me
		JOIN conversation_members peer USING (conversation_id)
		WHERE me.user_id=$1 AND peer.user_id=$2 AND me.user_id<>peer.user_id AND me.active AND peer.active
		LIMIT 1 FOR SHARE OF me, peer`, user, contact).Scan(&shared)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrConversationNotFound
	}
	if err != nil {
		return err
	}
	query := `DELETE FROM favorite_people WHERE user_id=$1 AND contact_id=$2`
	if enabled {
		query = `INSERT INTO favorite_people(user_id,contact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`
	}
	if _, err = tx.Exec(ctx, query, user, contact); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (r *Repository) SetPin(ctx context.Context, user, id uuid.UUID, enabled bool) error {
	tx, err := r.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Check archive state in a fresh statement after taking the same locks as SetArchived.
	var kind string
	err = tx.QueryRow(ctx, `SELECT c.kind FROM conversations c JOIN conversation_members m
		ON m.conversation_id=c.id AND m.user_id=$1 AND m.active WHERE c.id=$2 FOR UPDATE OF c,m`, user, id).Scan(&kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return application.ErrConversationNotFound
	}
	if err != nil {
		return err
	}
	if enabled {
		var archived bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM conversation_archives WHERE user_id=$1 AND conversation_id=$2)`, user, id).Scan(&archived); err != nil {
			return err
		}
		if archived {
			return application.ErrConversationNotFound
		}
		_, err = tx.Exec(ctx, `INSERT INTO conversation_pins(user_id,conversation_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, user, id)
	} else {
		_, err = tx.Exec(ctx, `DELETE FROM conversation_pins WHERE user_id=$1 AND conversation_id=$2`, user, id)
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
