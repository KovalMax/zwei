BEGIN;
SELECT pg_advisory_xact_lock(1515149647, 31);

-- Absent-ID restart barriers prevent a concurrent/future reservation until
-- the ID's encoded deadline. Expired IDs are rejected by reservation itself.
CREATE TABLE IF NOT EXISTS login_otp_restart_barriers (
    challenge_id bytea PRIMARY KEY CHECK (octet_length(challenge_id)=32),
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_otp_restart_barriers_expiry_idx ON login_otp_restart_barriers(expires_at);

INSERT INTO schema_migrations(version) VALUES ('0034_login_otp_restart') ON CONFLICT (version) DO NOTHING;
COMMIT;
