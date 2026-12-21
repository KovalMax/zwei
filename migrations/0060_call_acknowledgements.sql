BEGIN;
CREATE TABLE IF NOT EXISTS call_acknowledgements (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    operation_id uuid NOT NULL,
    conversation_id uuid,
    pending_ids uuid[] NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, operation_id)
);
CREATE INDEX IF NOT EXISTS call_acknowledgements_expiry ON call_acknowledgements(expires_at);
INSERT INTO schema_migrations(version) VALUES ('0060_call_acknowledgements') ON CONFLICT DO NOTHING;
COMMIT;
