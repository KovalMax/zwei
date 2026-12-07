BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Purpose-separated keyed browser pseudonyms provide per-browser issuance
-- limits without allowing activity from other browsers to exhaust an address.
ALTER TABLE login_otp_budget_events ADD COLUMN IF NOT EXISTS browser_key bytea;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='login_otp_budget_events'::regclass AND conname='login_otp_browser_key_length') THEN
        ALTER TABLE login_otp_budget_events ADD CONSTRAINT login_otp_browser_key_length CHECK (browser_key IS NULL OR octet_length(browser_key)=32);
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS login_otp_budget_browser_idx ON login_otp_budget_events(operation,browser_key,occurred_at) WHERE cooldown_granted;
CREATE INDEX IF NOT EXISTS login_otp_budget_legacy_active_idx ON login_otp_budget_events(challenge_id) WHERE operation=1 AND browser_key IS NULL AND cooldown_granted;
INSERT INTO schema_migrations(version) VALUES ('0037_login_otp_browser_budget') ON CONFLICT(version) DO NOTHING;
COMMIT;
