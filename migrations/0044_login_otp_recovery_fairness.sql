BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

ALTER TABLE login_otp_recovery_events DROP CONSTRAINT IF EXISTS login_otp_recovery_events_kind_check;
ALTER TABLE login_otp_recovery_events ADD CONSTRAINT login_otp_recovery_events_kind_check CHECK (kind IN (1,2,3,4));
-- A known issued challenge owns its restart barrier; it cannot exhaust the
-- separate unauthenticated absent-challenge barrier store.
ALTER TABLE login_otp_fence_records ADD COLUMN IF NOT EXISTS restart_blocked_until timestamptz;
ALTER TABLE login_otp_fence_records ADD COLUMN IF NOT EXISTS fence_replay_reserved_at timestamptz;
ALTER TABLE login_otp_fence_records ADD COLUMN IF NOT EXISTS restart_replay_reserved_at timestamptz;

INSERT INTO schema_migrations(version) VALUES ('0044_login_otp_recovery_fairness') ON CONFLICT(version) DO NOTHING;
COMMIT;
