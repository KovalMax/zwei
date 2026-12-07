BEGIN;

-- Empty means literal, including every row written before this migration.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS body_format text NOT NULL DEFAULT '';

INSERT INTO schema_migrations (version) VALUES ('0030_message_body_format')
ON CONFLICT (version) DO NOTHING;

COMMIT;
