BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Fixed one-time snapshot of IDs already known at cutover. IDs are public,
-- high-entropy selectors; only their SHA-256 digests and actual expiries are
-- retained. Runtime never inserts into this table.
CREATE TABLE IF NOT EXISTS login_otp_legacy_id_guards (
    challenge_hash bytea PRIMARY KEY CHECK(octet_length(challenge_hash)=32),
    actual_expires_at timestamptz NOT NULL
);

DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM schema_migrations WHERE version='0046_login_otp_legacy_id_guards') THEN
        -- Old issuers and recovery operations must already be stopped and
        -- drained. Lock also prevents a write from racing the snapshot itself.
        LOCK TABLE login_otp_fence_records IN SHARE ROW EXCLUSIVE MODE;
        IF (SELECT count(*) FROM login_otp_fence_records)>67584 THEN
            RAISE EXCEPTION 'OTP marker count exceeds safe legacy guard bound';
        END IF;
        INSERT INTO login_otp_legacy_id_guards(challenge_hash,actual_expires_at)
        SELECT pg_catalog.sha256(challenge_id),expires_at FROM login_otp_fence_records;
        -- Every snapshot ID is rejected on future issuance, so opaque random
        -- prefixes no longer need to pin a recovery marker until year 2106.
        UPDATE login_otp_fence_records SET restart_blocked_until=clock_timestamp()
        WHERE restart_blocked_until>clock_timestamp();
    END IF;
END $$;

INSERT INTO schema_migrations(version) VALUES ('0046_login_otp_legacy_id_guards') ON CONFLICT(version) DO NOTHING;
COMMIT;
