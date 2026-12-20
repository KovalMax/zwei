BEGIN;

-- A verified device confirms the original message once for its owner.
-- Device retirement must not undo that fact. Socket enqueue is unrelated.
CREATE TABLE IF NOT EXISTS message_receipts (
    message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS message_receipts_user_idx ON message_receipts(user_id);

INSERT INTO schema_migrations (version) VALUES ('0057_message_receipts') ON CONFLICT DO NOTHING;
COMMIT;
