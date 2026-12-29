BEGIN;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS reset_hash bytea,
    ADD COLUMN IF NOT EXISTS reset_expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS reset_version bigint,
    ADD COLUMN IF NOT EXISTS reset_attempted_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS users_reset_hash ON users(reset_hash) WHERE reset_hash IS NOT NULL;
INSERT INTO schema_migrations(version) VALUES ('0063_account_reset') ON CONFLICT DO NOTHING;
COMMIT;
