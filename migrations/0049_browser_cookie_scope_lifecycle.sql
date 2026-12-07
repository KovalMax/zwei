BEGIN;
SELECT pg_advisory_xact_lock(1515149647,49);

ALTER TABLE browser_cookie_scopes
    ALTER COLUMN secret_hash DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS authority text,
    ADD COLUMN IF NOT EXISTS epoch smallint CHECK (epoch = 3),
    ADD COLUMN IF NOT EXISTS confirmed_at timestamptz,
    ADD COLUMN IF NOT EXISTS bootstrap_deadline timestamptz,
    ADD COLUMN IF NOT EXISTS abandoned_at timestamptz;

-- Rows written by the unwired 0048 foundation have no authority or epoch and
-- are ineligible for authentication. No existing reservation is reclaimed.
ALTER TABLE browser_cookie_reservations
    ADD COLUMN IF NOT EXISTS cookie_name text CHECK (length(cookie_name) BETWEEN 1 AND 128),
    ADD COLUMN IF NOT EXISTS observed_at timestamptz,
    ADD COLUMN IF NOT EXISTS deletion_nonce bytea CHECK (octet_length(deletion_nonce) = 32),
    ADD COLUMN IF NOT EXISTS deletion_key_hash bytea CHECK (octet_length(deletion_key_hash) = 32),
    ADD COLUMN IF NOT EXISTS deletion_deadline timestamptz,
    ADD COLUMN IF NOT EXISTS retired_at timestamptz;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='0049_browser_cookie_scope_lifecycle') THEN
        ALTER TABLE browser_cookie_scopes ADD CONSTRAINT browser_cookie_scope_binding
            CHECK ((authority IS NULL) = (epoch IS NULL)
                AND (bootstrap_deadline IS NULL) = (epoch IS NULL)
                AND (confirmed_at IS NULL OR (epoch IS NOT NULL AND abandoned_at IS NULL))
                AND (abandoned_at IS NULL) = (secret_hash IS NOT NULL));
        ALTER TABLE browser_cookie_reservations ADD CONSTRAINT browser_cookie_retirement_state
            CHECK ((observed_at IS NULL OR proof_hash IS NOT NULL)
                AND (deletion_key_hash IS NULL OR observed_at IS NOT NULL)
                AND (deletion_nonce IS NULL) = (deletion_deadline IS NULL)
                AND ((deletion_deadline IS NOT NULL) = (deletion_key_hash IS NOT NULL AND retired_at IS NULL))
                AND (retired_at IS NULL OR deletion_key_hash IS NOT NULL));
        DROP INDEX browser_cookie_live_debits;
    END IF;
END $$;

-- A swept bootstrap keeps its primary-key identity but no credential digest.
CREATE INDEX IF NOT EXISTS browser_cookie_pending_bootstrap_expiry
    ON browser_cookie_scopes (bootstrap_deadline, scope_id)
    WHERE confirmed_at IS NULL AND abandoned_at IS NULL AND bootstrap_deadline IS NOT NULL;

-- Only expired, unconsumed requests move here. Their IDs must never reopen.
CREATE TABLE IF NOT EXISTS browser_cookie_expired_requests (
    scope_id uuid NOT NULL REFERENCES browser_cookie_scopes(scope_id),
    request_id uuid NOT NULL,
    PRIMARY KEY (scope_id, request_id)
);

-- Issued reservations and retired receipt/name/proof identities are durable.
-- No time-based deletion can establish that a committed cookie was removed.
CREATE UNIQUE INDEX IF NOT EXISTS browser_cookie_name_once
    ON browser_cookie_reservations (cookie_name) WHERE cookie_name IS NOT NULL;
CREATE INDEX IF NOT EXISTS browser_cookie_live_debits
    ON browser_cookie_reservations (scope_id) WHERE NOT expired AND retired_at IS NULL;

INSERT INTO schema_migrations(version) VALUES ('0049_browser_cookie_scope_lifecycle') ON CONFLICT(version) DO NOTHING;
COMMIT;
