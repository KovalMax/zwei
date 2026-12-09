BEGIN;

-- Upgrade an early, unwired 0031 installation as well as a fresh schema.
-- Share the 0031 lock: parallel migration runners can overlap these files.
SELECT pg_advisory_xact_lock(1515149647, 31);

ALTER TABLE login_otp_challenges ADD COLUMN IF NOT EXISTS proof_hash bytea;
ALTER TABLE login_otp_challenges ADD COLUMN IF NOT EXISTS email_key bytea;
ALTER TABLE login_otp_challenges ADD COLUMN IF NOT EXISTS fenced_at timestamptz;
ALTER TABLE login_otp_challenges ADD COLUMN IF NOT EXISTS redeemed_browser_id uuid;
ALTER TABLE login_otp_challenges ADD COLUMN IF NOT EXISTS redeemed_generation uuid;

-- Earlier, unwired challenges have no browser/device proof and cannot safely
-- be upgraded. Invalidate those ephemeral credentials; sessions are untouched.
DELETE FROM login_otp_challenges WHERE proof_hash IS NULL OR email_key IS NULL;
ALTER TABLE login_otp_challenges ALTER COLUMN proof_hash SET NOT NULL;
ALTER TABLE login_otp_challenges ALTER COLUMN email_key SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='login_otp_challenges'::regclass AND conname='login_otp_proof_hash_length') THEN
        ALTER TABLE login_otp_challenges ADD CONSTRAINT login_otp_proof_hash_length CHECK (octet_length(proof_hash) = 32);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='login_otp_challenges'::regclass AND conname='login_otp_email_key_length') THEN
        ALTER TABLE login_otp_challenges ADD CONSTRAINT login_otp_email_key_length CHECK (octet_length(email_key) = 32);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='login_otp_challenges'::regclass AND conname='login_otp_redeemed_binding_pair') THEN
        ALTER TABLE login_otp_challenges ADD CONSTRAINT login_otp_redeemed_binding_pair CHECK ((redeemed_browser_id IS NULL) = (redeemed_generation IS NULL));
    END IF;
END $$;

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_challenge_id bytea;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_proof_hash bytea;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_browser_id uuid;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS otp_generation uuid;
CREATE UNIQUE INDEX IF NOT EXISTS sessions_otp_challenge_idx ON sessions (otp_challenge_id) WHERE otp_challenge_id IS NOT NULL;

INSERT INTO schema_migrations(version) VALUES ('0032_login_otp_fence_upgrade') ON CONFLICT (version) DO NOTHING;
COMMIT;
