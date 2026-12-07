BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Independent lanes prevent verification and invalid proofs from consuming
-- the bounded capacity reserved for proof-authorized recovery.
CREATE TABLE IF NOT EXISTS login_otp_recovery_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind smallint NOT NULL CHECK (kind IN (1,2,3)),
    source_key bytea NOT NULL CHECK (octet_length(source_key)=32),
    occurred_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_otp_recovery_events_kind_time_idx ON login_otp_recovery_events(kind,occurred_at);
CREATE INDEX IF NOT EXISTS login_otp_recovery_events_source_idx ON login_otp_recovery_events(kind,source_key,occurred_at);

INSERT INTO schema_migrations(version) VALUES ('0043_login_otp_recovery_budget') ON CONFLICT(version) DO NOTHING;
COMMIT;
