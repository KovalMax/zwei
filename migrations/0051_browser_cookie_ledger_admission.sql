BEGIN;
SELECT pg_advisory_xact_lock(1515149647,51);

-- One durable serialization point makes every Auth replica observe the same
-- admission policy and occupancy before it creates ledger rows.
CREATE TABLE IF NOT EXISTS browser_cookie_admission (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    provisional_limit integer NOT NULL CHECK (provisional_limit > 0),
    confirmed_limit integer NOT NULL CHECK (confirmed_limit > 0),
    reservation_limit integer NOT NULL CHECK (reservation_limit > 0),
    provisional_count bigint NOT NULL DEFAULT 0 CHECK (provisional_count >= 0),
    confirmed_count bigint NOT NULL DEFAULT 0 CHECK (confirmed_count >= 0),
    reservation_count bigint NOT NULL DEFAULT 0 CHECK (reservation_count >= 0)
);

INSERT INTO schema_migrations(version) VALUES ('0051_browser_cookie_ledger_admission') ON CONFLICT(version) DO NOTHING;
COMMIT;
