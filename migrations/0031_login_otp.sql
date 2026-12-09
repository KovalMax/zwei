BEGIN;

-- IF NOT EXISTS alone does not serialize competing CREATE TABLE/INDEX calls.
SELECT pg_advisory_xact_lock(1515149647, 31);

-- Retain the challenge-to-session fence binding for as long as the session
-- exists, even after the short-lived challenge row has been cleaned up.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_challenge_id bytea;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_proof_hash bytea;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_browser_id uuid;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_generation uuid;
CREATE UNIQUE INDEX IF NOT EXISTS sessions_otp_challenge_idx ON sessions (otp_challenge_id) WHERE otp_challenge_id IS NOT NULL;

-- Ephemeral login credentials: the keyed verifier is not a recoverable code.
-- Expired/redeemed records require bounded cleanup by the future issuance path.
CREATE TABLE IF NOT EXISTS login_otp_challenges (
    challenge_id bytea PRIMARY KEY CHECK (octet_length(challenge_id) = 32),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_session_version bigint NOT NULL CHECK (user_session_version > 0),
    verifier bytea NOT NULL CHECK (octet_length(verifier) = 32),
    proof_hash bytea NOT NULL CHECK (octet_length(proof_hash) = 32),
    email_key bytea NOT NULL CHECK (octet_length(email_key) = 32),
    expires_at timestamptz NOT NULL,
    attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    redeemed_at timestamptz,
    fenced_at timestamptz,
    redeemed_browser_id uuid,
    redeemed_generation uuid,
    CHECK ((redeemed_browser_id IS NULL) = (redeemed_generation IS NULL)),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS login_otp_challenges_expiry_idx
    ON login_otp_challenges (expires_at);

-- Only keyed digests of source and normalized email are stored. Admission is
-- serialized per operation before inserts, bounding event volume globally.
CREATE TABLE IF NOT EXISTS login_otp_budget_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    operation smallint NOT NULL CHECK (operation IN (1, 2)),
    source_key bytea NOT NULL CHECK (octet_length(source_key) = 32),
    email_key bytea NOT NULL CHECK (octet_length(email_key) = 32),
    admitted boolean NOT NULL,
    occurred_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_otp_budget_events_time_idx
    ON login_otp_budget_events (occurred_at);
CREATE INDEX IF NOT EXISTS login_otp_budget_events_operation_time_idx
    ON login_otp_budget_events (operation, occurred_at);

INSERT INTO schema_migrations (version) VALUES ('0031_login_otp')
ON CONFLICT (version) DO NOTHING;

COMMIT;
