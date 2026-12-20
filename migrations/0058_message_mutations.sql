BEGIN;

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS message_change_number bigint NOT NULL DEFAULT 0;

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    ADD COLUMN IF NOT EXISTS edited_at timestamptz,
    ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
    ADD COLUMN IF NOT EXISTS change_number bigint CHECK (change_number > 0);

-- Only the latest projection is retained. Ordinary sends are not changes.
CREATE UNIQUE INDEX IF NOT EXISTS messages_conversation_change_idx
    ON messages (conversation_id, change_number) WHERE change_number IS NOT NULL;

INSERT INTO schema_migrations (version) VALUES ('0058_message_mutations') ON CONFLICT DO NOTHING;
COMMIT;
