BEGIN;
SELECT pg_advisory_xact_lock(1515149647, 31);

-- Every admitted request receives a proof-bound row, including nonexistent,
-- blocked and administrator accounts. Nullable identity denotes a decoy.
ALTER TABLE login_otp_challenges ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE login_otp_challenges ALTER COLUMN user_session_version DROP NOT NULL;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='login_otp_challenges'::regclass AND conname='login_otp_identity_pair') THEN
        ALTER TABLE login_otp_challenges ADD CONSTRAINT login_otp_identity_pair CHECK ((user_id IS NULL) = (user_session_version IS NULL));
    END IF;
END $$;

ALTER TABLE login_otp_budget_events ADD COLUMN IF NOT EXISTS cooldown_granted boolean NOT NULL DEFAULT false;
ALTER TABLE login_otp_budget_events ADD COLUMN IF NOT EXISTS challenge_id bytea;
UPDATE login_otp_budget_events SET cooldown_granted=true WHERE operation=1 AND admitted AND NOT cooldown_granted;
CREATE UNIQUE INDEX IF NOT EXISTS login_otp_budget_challenge_idx ON login_otp_budget_events(challenge_id) WHERE challenge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS login_otp_budget_email_idx ON login_otp_budget_events(operation,email_key,occurred_at) WHERE admitted OR cooldown_granted;
CREATE INDEX IF NOT EXISTS login_otp_challenges_created_idx ON login_otp_challenges(created_at);

-- The fence binding is kept while a refresh can rotate or an issued access
-- token may still validate. OTP requires access lifetimes <= 1h and all token
-- verifier/auth clocks within 5 minutes of PostgreSQL. 71 minutes after the
-- transaction commits bounds both clock directions, the token lifetime, and
-- a final 30-second WebSocket ticket minted just before access expiry.
ALTER TABLE browser_auth_heads ADD COLUMN IF NOT EXISTS otp_access_cleanup_after timestamptz;
-- Earlier writers did not attest their access-token lifetime. Their horizons
-- remain infinite until the generation is invalidated or an operator performs
-- a separately reviewed, clock-safe cutover.
UPDATE browser_auth_heads h SET otp_access_cleanup_after='infinity'::timestamptz
WHERE otp_access_cleanup_after IS NULL AND EXISTS (
    SELECT 1 FROM sessions s WHERE s.otp_challenge_id IS NOT NULL AND s.otp_browser_id=h.browser_id AND s.otp_generation=h.generation AND s.user_id=h.user_id
);
CREATE INDEX IF NOT EXISTS sessions_otp_fence_scan_idx ON sessions(id) WHERE otp_challenge_id IS NOT NULL;

-- Deferral timestamps the horizon after token issuance, including rotations
-- performed by a compatible older replica. The UPDATE condition prevents the
-- trigger's own horizon-only write from recursively scheduling another event.
CREATE OR REPLACE FUNCTION login_otp_extend_access_horizon() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.current_refresh_hash IS NOT NULL THEN
        UPDATE browser_auth_heads SET otp_access_cleanup_after=CASE
            WHEN current_setting('zwei.otp_safe_access',true)='1' THEN GREATEST(otp_access_cleanup_after,clock_timestamp()+interval '71 minutes')
            ELSE 'infinity'::timestamptz END
        WHERE browser_id=NEW.browser_id AND generation=NEW.generation AND user_id=NEW.user_id
          AND current_refresh_hash=NEW.current_refresh_hash AND otp_access_cleanup_after IS NOT NULL;
    END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS login_otp_horizon_insert ON browser_auth_heads;
CREATE CONSTRAINT TRIGGER login_otp_horizon_insert AFTER INSERT ON browser_auth_heads
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION login_otp_extend_access_horizon();
DROP TRIGGER IF EXISTS login_otp_horizon_update ON browser_auth_heads;
CREATE CONSTRAINT TRIGGER login_otp_horizon_update AFTER UPDATE ON browser_auth_heads
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN (OLD.current_refresh_hash IS DISTINCT FROM NEW.current_refresh_hash OR OLD.generation IS DISTINCT FROM NEW.generation OR OLD.user_id IS DISTINCT FROM NEW.user_id)
    EXECUTE FUNCTION login_otp_extend_access_horizon();

INSERT INTO schema_migrations(version) VALUES ('0033_login_otp_decoys_retention') ON CONFLICT (version) DO NOTHING;
COMMIT;
