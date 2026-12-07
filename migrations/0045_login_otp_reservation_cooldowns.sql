BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Opaque keyed pseudonyms only: this public admission tombstone does not hold
-- a challenge, proof, verifier, code, recipient address or delivery outcome.
CREATE TABLE IF NOT EXISTS login_otp_reservation_cooldowns (
    browser_key bytea NOT NULL CHECK(octet_length(browser_key)=32),
    recipient_key bytea NOT NULL CHECK(octet_length(recipient_key)=32),
    created_at timestamptz NOT NULL,
    PRIMARY KEY(browser_key,recipient_key)
);
CREATE INDEX IF NOT EXISTS login_otp_reservation_cooldowns_created_idx ON login_otp_reservation_cooldowns(created_at);

CREATE TABLE IF NOT EXISTS login_otp_cooldown_cutover (
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
    not_before timestamptz NOT NULL
);
-- Older versions could discard failed handoffs without retaining enough
-- pseudonymous linkage. Stop and drain them before migrating, then pause all
-- issuance uniformly until every possible older reservation has aged out.
DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM schema_migrations WHERE version='0045_login_otp_reservation_cooldowns') THEN
        -- Preserve any older active proof-bearing challenge, even if an old
        -- schema gave it an expiry longer than ten minutes. Include fenced and
        -- redeemed rows alike; delivery outcome must not alter cooldown state.
        INSERT INTO login_otp_reservation_cooldowns(browser_key,recipient_key,created_at)
        SELECT browser_key,email_key,max(GREATEST(created_at,expires_at-interval '10 minutes'))
        FROM login_otp_challenges
        WHERE browser_key IS NOT NULL AND (created_at+interval '10 minutes'>clock_timestamp() OR expires_at>clock_timestamp())
        GROUP BY browser_key,email_key
        ON CONFLICT(browser_key,recipient_key) DO UPDATE SET created_at=GREATEST(login_otp_reservation_cooldowns.created_at,EXCLUDED.created_at);
        IF EXISTS(SELECT 1 FROM login_otp_budget_events WHERE operation=1 AND occurred_at>clock_timestamp()-interval '10 minutes')
           OR EXISTS(SELECT 1 FROM login_otp_challenges WHERE created_at>clock_timestamp()-interval '10 minutes') THEN
            INSERT INTO login_otp_cooldown_cutover(singleton,not_before) VALUES(true,clock_timestamp()+interval '10 minutes') ON CONFLICT(singleton) DO NOTHING;
        END IF;
    END IF;
END $$;

INSERT INTO schema_migrations(version) VALUES ('0045_login_otp_reservation_cooldowns') ON CONFLICT(version) DO NOTHING;
COMMIT;
