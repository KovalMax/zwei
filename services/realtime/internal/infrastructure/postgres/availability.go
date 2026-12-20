package postgres

import (
	"context"

	"github.com/google/uuid"
)

func (r *PresenceRepository) Availability(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]string, error) {
	rows, err := r.db.Query(ctx, `SELECT id,CASE WHEN availability='dnd' AND dnd_until<=now() THEN 'online' ELSE availability END
		FROM users WHERE id=ANY($1)`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make(map[uuid.UUID]string, len(ids))
	for rows.Next() {
		var id uuid.UUID
		var status string
		if err := rows.Scan(&id, &status); err != nil {
			return nil, err
		}
		result[id] = status
	}
	return result, rows.Err()
}
