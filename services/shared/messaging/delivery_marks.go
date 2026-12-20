package messaging

import (
	"context"

	"github.com/google/uuid"
)

// DeliveryMark identifies a message admitted to a device's socket queue.
type DeliveryMark struct {
	DeviceID  uuid.UUID
	MessageID uuid.UUID
}

// MarkDeliveredBatch records live creation admissions that are still current
// and visible to the device. Contended rows stay pending for replay.
func (r *DeliveryRepository) MarkDeliveredBatch(ctx context.Context, marks []DeliveryMark) error {
	if len(marks) == 0 {
		return nil
	}
	deviceIDs := make([]uuid.UUID, len(marks))
	messageIDs := make([]uuid.UUID, len(marks))
	for i, mark := range marks {
		deviceIDs[i] = mark.DeviceID
		messageIDs[i] = mark.MessageID
	}
	_, err := r.db.Exec(ctx, `WITH valid AS (
		SELECT d.message_id, d.device_id, m.expires_at FROM message_delivery d
		JOIN unnest($1::uuid[], $2::uuid[]) AS mark(device_id, message_id)
			ON d.device_id = mark.device_id AND d.message_id = mark.message_id
		JOIN devices device ON device.id = d.device_id
		JOIN messages m ON m.id = d.message_id
		JOIN conversation_members member ON `+visibleMembershipJoin+` AND member.user_id = device.user_id
		WHERE d.delivered_at IS NULL AND device.revoked_at IS NULL AND m.revision = 1 AND `+unexpiredMessage+`
		ORDER BY d.message_id, d.device_id
		FOR UPDATE OF d SKIP LOCKED FOR SHARE OF device, m, member SKIP LOCKED
	) UPDATE message_delivery d SET delivered_at = clock_timestamp()
		FROM valid WHERE d.message_id = valid.message_id AND d.device_id = valid.device_id
		AND d.delivered_at IS NULL
		AND (valid.expires_at IS NULL OR valid.expires_at > clock_timestamp())`, deviceIDs, messageIDs)
	return err
}
