BEGIN;
SELECT pg_advisory_xact_lock(1515149647,31);

-- Nullable for legacy warm-up rows; new slots are tied to one challenge so
-- a failed queue handoff can release only its own unused reservation.
ALTER TABLE login_otp_delivery_events ADD COLUMN IF NOT EXISTS challenge_id bytea;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='login_otp_delivery_events'::regclass AND conname='login_otp_delivery_challenge_length') THEN
        ALTER TABLE login_otp_delivery_events ADD CONSTRAINT login_otp_delivery_challenge_length CHECK (challenge_id IS NULL OR octet_length(challenge_id)=32);
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS login_otp_delivery_challenge_idx ON login_otp_delivery_events(challenge_id) WHERE challenge_id IS NOT NULL;
INSERT INTO schema_migrations(version) VALUES ('0040_login_otp_delivery_reservations') ON CONFLICT(version) DO NOTHING;
COMMIT;
