BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- NULL means an existing or settled challenge. New reservations have a short
-- pending deadline; old challenges remain valid through an upgrade.
ALTER TABLE login_otp_challenges ADD COLUMN IF NOT EXISTS delivery_pending_until timestamptz;

INSERT INTO schema_migrations(version) VALUES ('0042_login_otp_pending_delivery') ON CONFLICT(version) DO NOTHING;
COMMIT;
