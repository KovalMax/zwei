BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Fixed-size keyset cursors ensure a locked second-stage
-- page cannot indefinitely starve later reclaimable rows.
CREATE TABLE IF NOT EXISTS login_otp_reclaim_cursors (
    kind text PRIMARY KEY CHECK (kind IN ('bindings','markers')),
    after_user uuid
);
INSERT INTO login_otp_reclaim_cursors(kind) VALUES ('bindings'),('markers') ON CONFLICT(kind) DO NOTHING;
INSERT INTO schema_migrations(version) VALUES ('0036_login_otp_reclaim_cursors') ON CONFLICT(version) DO NOTHING;
COMMIT;
