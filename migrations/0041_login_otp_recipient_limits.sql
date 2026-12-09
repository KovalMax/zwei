BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Separate one-hour accounting from the shorter-lived source event ledger.
-- Recipient keys are server-keyed digests; no address or credential is stored.
CREATE TABLE IF NOT EXISTS login_otp_recipient_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    operation smallint NOT NULL CHECK (operation IN (1,2)),
    recipient_key bytea NOT NULL CHECK (octet_length(recipient_key)=32),
    challenge_id bytea CHECK (challenge_id IS NULL OR octet_length(challenge_id)=32),
    occurred_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_otp_recipient_events_window_idx ON login_otp_recipient_events(operation,recipient_key,occurred_at);
CREATE INDEX IF NOT EXISTS login_otp_recipient_events_time_idx ON login_otp_recipient_events(occurred_at);
CREATE UNIQUE INDEX IF NOT EXISTS login_otp_recipient_issuance_challenge_idx ON login_otp_recipient_events(challenge_id) WHERE operation=1 AND challenge_id IS NOT NULL;

-- Previous versions kept only 15 minutes of budget history. Existing accounts
-- require one conservative hour with OTP issuance/verification paused; recovery
-- and password login remain available. A fresh empty install has no hold.
CREATE TABLE IF NOT EXISTS login_otp_recipient_cutover (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    not_before timestamptz NOT NULL
);
DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM schema_migrations WHERE version='0041_login_otp_recipient_limits')
       AND (EXISTS(SELECT 1 FROM users) OR EXISTS(SELECT 1 FROM login_otp_challenges) OR EXISTS(SELECT 1 FROM login_otp_budget_events)) THEN
        INSERT INTO login_otp_recipient_cutover(singleton,not_before) VALUES(true,clock_timestamp()+interval '1 hour') ON CONFLICT(singleton) DO NOTHING;
    END IF;
END $$;

INSERT INTO schema_migrations(version) VALUES ('0041_login_otp_recipient_limits') ON CONFLICT(version) DO NOTHING;
COMMIT;
