BEGIN;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS setup_reissue_attempted_at timestamptz,
    ADD COLUMN IF NOT EXISTS setup_reissue_window_started_at timestamptz,
    ADD COLUMN IF NOT EXISTS setup_reissue_attempts smallint NOT NULL DEFAULT 0 CHECK (setup_reissue_attempts >= 0);

INSERT INTO schema_migrations (version) VALUES ('0061_password_setup_reissue') ON CONFLICT DO NOTHING;
COMMIT;
