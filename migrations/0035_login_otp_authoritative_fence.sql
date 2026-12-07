BEGIN;
SELECT pg_advisory_xact_lock(1515149647, 31);

-- Independent of user/account locks: every admitted real or decoy challenge
-- has a proof-bound authoritative marker. Validators fail closed if missing.
CREATE TABLE IF NOT EXISTS login_otp_fence_records (
    challenge_id bytea PRIMARY KEY CHECK (octet_length(challenge_id)=32),
    proof_hash bytea NOT NULL CHECK (octet_length(proof_hash)=32),
    verifier bytea NOT NULL CHECK (octet_length(verifier)=32),
    email_key bytea NOT NULL CHECK (octet_length(email_key)=32),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    fenced_at timestamptz
);
CREATE INDEX IF NOT EXISTS login_otp_fence_records_created_idx ON login_otp_fence_records(created_at);

ALTER TABLE browser_auth_heads ADD COLUMN IF NOT EXISTS otp_fence_id bytea;
CREATE INDEX IF NOT EXISTS browser_auth_heads_otp_fence_idx ON browser_auth_heads(otp_fence_id) WHERE otp_fence_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_otp_fence_user_idx ON sessions(user_id,id) WHERE otp_challenge_id IS NOT NULL;
-- Backfill exactly once. Replaying a migration must not resurrect deliberately
-- reclaimed markers or reattach an already-detached live browser generation.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='0035_login_otp_authoritative_fence') THEN
        INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at,attempts,fenced_at)
        SELECT challenge_id,proof_hash,verifier,email_key,expires_at,created_at,attempts,fenced_at FROM login_otp_challenges
        ON CONFLICT(challenge_id) DO NOTHING;

        -- Preserve pre-migration OTP heads whose challenge was already cleaned
        -- up. Their original code is expired and cannot be redeemed again.
        INSERT INTO login_otp_fence_records(challenge_id,proof_hash,verifier,email_key,expires_at,created_at)
        SELECT s.otp_challenge_id,s.otp_proof_hash,decode(repeat('00',32),'hex'),decode(repeat('00',32),'hex'),
               clock_timestamp()-interval '1 second',clock_timestamp()-interval '61 minutes'
        FROM sessions s WHERE s.otp_challenge_id IS NOT NULL AND octet_length(s.otp_proof_hash)=32
        ON CONFLICT(challenge_id) DO NOTHING;

        UPDATE browser_auth_heads h SET otp_fence_id=s.otp_challenge_id FROM sessions s
        WHERE h.otp_fence_id IS NULL AND s.otp_challenge_id IS NOT NULL AND s.otp_browser_id=h.browser_id
          AND s.otp_generation=h.generation AND s.user_id=h.user_id
          AND EXISTS(SELECT 1 FROM login_otp_fence_records f WHERE f.challenge_id=s.otp_challenge_id);
    END IF;
END $$;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='browser_auth_heads'::regclass AND conname='browser_auth_heads_otp_fence_fk') THEN
        ALTER TABLE browser_auth_heads ADD CONSTRAINT browser_auth_heads_otp_fence_fk FOREIGN KEY(otp_fence_id) REFERENCES login_otp_fence_records(challenge_id);
    END IF;
END $$;

-- Compatible older replacements must not inherit another generation's fence.
CREATE OR REPLACE FUNCTION login_otp_clear_replaced_head_marker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.generation IS DISTINCT FROM NEW.generation OR OLD.user_id IS DISTINCT FROM NEW.user_id THEN
        NEW.otp_fence_id := NULL;
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS login_otp_clear_replaced_head_marker ON browser_auth_heads;
CREATE TRIGGER login_otp_clear_replaced_head_marker BEFORE UPDATE OF generation,user_id ON browser_auth_heads
    FOR EACH ROW EXECUTE FUNCTION login_otp_clear_replaced_head_marker();

INSERT INTO schema_migrations(version) VALUES ('0035_login_otp_authoritative_fence') ON CONFLICT (version) DO NOTHING;
COMMIT;
