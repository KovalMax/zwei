BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Persist the browser pseudonym on the challenge itself: early 0031/0032
-- events were not challenge-linked, and later event cleanup must not make an
-- active challenge indistinguishable from an unlinked legacy credential.
ALTER TABLE login_otp_challenges ADD COLUMN IF NOT EXISTS browser_key bytea;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='login_otp_challenges'::regclass AND conname='login_otp_challenge_browser_key_length') THEN
        ALTER TABLE login_otp_challenges ADD CONSTRAINT login_otp_challenge_browser_key_length CHECK (browser_key IS NULL OR octet_length(browser_key)=32);
    END IF;
END $$;
UPDATE login_otp_challenges c SET browser_key=e.browser_key
FROM login_otp_budget_events e
WHERE c.browser_key IS NULL AND e.operation=1 AND e.challenge_id=c.challenge_id AND e.browser_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS login_otp_challenges_browser_email_idx
    ON login_otp_challenges(browser_key,email_key,expires_at) WHERE browser_key IS NOT NULL AND redeemed_at IS NULL;

-- The original ledger did not record SMTP attempts. During the first upgrade,
-- recent pre-ledger issuance receives a one-minute global warm-up reservation.
-- Stop and drain old issuers before migrating; replay cannot extend the pause.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='0039_login_otp_upgrade_safety')
       AND (EXISTS(SELECT 1 FROM login_otp_budget_events WHERE operation=1 AND occurred_at>clock_timestamp()-interval '15 minutes')
         OR EXISTS(SELECT 1 FROM login_otp_challenges WHERE created_at>clock_timestamp()-interval '15 minutes')) THEN
        INSERT INTO login_otp_delivery_events(occurred_at) SELECT clock_timestamp() FROM generate_series(1,24);
    END IF;
END $$;

INSERT INTO schema_migrations(version) VALUES ('0039_login_otp_upgrade_safety') ON CONFLICT(version) DO NOTHING;
COMMIT;
