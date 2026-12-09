-- Widen the existing reservation check without changing the active epoch or
-- the rotation-only rule for prior proofs. Existing rows already satisfy
-- the wider check; new writes are checked as soon as the swap commits.
BEGIN;
SELECT pg_advisory_xact_lock(1515149647,50);

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid='browser_cookie_reservations'::regclass
            AND conname='browser_cookie_reservations_purpose_v3_check'
    ) THEN
        ALTER TABLE browser_cookie_reservations ADD CONSTRAINT browser_cookie_reservations_purpose_v3_check
            CHECK (purpose IN ('password','invitation','setup','rotation','otp')) NOT VALID;
    END IF;
    ALTER TABLE browser_cookie_reservations DROP CONSTRAINT IF EXISTS browser_cookie_reservations_purpose_check;
END $$;
COMMIT;

-- Validate after releasing the exclusive swap lock. If interrupted after
-- the first commit, replay safely completes this validation and records it.
BEGIN;
SELECT pg_advisory_xact_lock(1515149647,50);
ALTER TABLE browser_cookie_reservations VALIDATE CONSTRAINT browser_cookie_reservations_purpose_v3_check;
INSERT INTO schema_migrations(version) VALUES ('0050_browser_cookie_otp_reservation_purpose') ON CONFLICT(version) DO NOTHING;
COMMIT;
