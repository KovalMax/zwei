BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Counts SMTP attempts only; no recipient, source or credential is stored.
CREATE TABLE IF NOT EXISTS login_otp_delivery_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_otp_delivery_events_time_idx ON login_otp_delivery_events(occurred_at);
INSERT INTO schema_migrations(version) VALUES ('0038_login_otp_delivery_budget') ON CONFLICT(version) DO NOTHING;
COMMIT;
