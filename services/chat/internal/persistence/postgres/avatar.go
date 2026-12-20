package postgres

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (r *Repository) Picture(ctx context.Context, viewer, target uuid.UUID, group bool) ([]byte, string, error) {
	query := `SELECT avatar_jpeg,bio FROM users WHERE id=$2 AND ($1=$2 OR EXISTS (
		SELECT 1 FROM conversation_members viewer JOIN conversation_members peer USING (conversation_id)
		WHERE viewer.user_id=$1 AND peer.user_id=$2 AND viewer.active AND peer.active))`
	if group {
		query = `SELECT c.avatar_jpeg,'' FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
		WHERE c.kind='group' AND c.id=$2 AND m.user_id=$1 AND m.active`
	}
	var picture []byte
	var bio string
	err := r.db.QueryRow(ctx, query, viewer, target).Scan(&picture, &bio)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", ErrNotFound
	}
	return picture, bio, err
}

func (r *Repository) SetPicture(ctx context.Context, owner, target uuid.UUID, group bool, picture []byte) error {
	query := `UPDATE users SET avatar_jpeg=$3 WHERE id=$1 AND id=$2`
	if group {
		query = `UPDATE conversations SET avatar_jpeg=$3 WHERE kind='group' AND id=$2 AND owner_id=$1
		AND EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=$2 AND user_id=$1 AND active)`
	}
	tag, err := r.db.Exec(ctx, query, owner, target, picture)
	if err == nil && tag.RowsAffected() != 1 {
		return ErrNotFound
	}
	return err
}
func (r *Repository) VisiblePictures(ctx context.Context, viewer uuid.UUID, users, groups []uuid.UUID) ([]uuid.UUID, error) {
	rows, err := r.db.Query(ctx, `SELECT id FROM users WHERE id=ANY($2) AND avatar_jpeg IS NOT NULL AND (id=$1 OR EXISTS(
		SELECT 1 FROM conversation_members viewer JOIN conversation_members peer USING(conversation_id)
		WHERE viewer.user_id=$1 AND peer.user_id=users.id AND viewer.active AND peer.active))
		UNION ALL SELECT c.id FROM conversations c JOIN conversation_members m ON c.id=m.conversation_id
		WHERE c.kind='group' AND c.id=ANY($3) AND c.avatar_jpeg IS NOT NULL AND m.user_id=$1 AND m.active`, viewer, users, groups)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
}
