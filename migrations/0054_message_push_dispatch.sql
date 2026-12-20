-- Fail fast if another runner holds the lock. Waiting in a statement could
-- hold an old snapshot that blocks the other runner's concurrent index build.
-- psql releases the session lock on exit, including when a statement fails.
DO $$
BEGIN
    IF NOT pg_try_advisory_lock(1515668809, 54) THEN
        RAISE EXCEPTION '0054_message_push_dispatch is already running'
            USING HINT = 'Rerun the migration after the other runner exits.';
    END IF;
END $$;

-- Store the fingerprints accepted by a provider for each intent. Adding the
-- nullable column without a default needs no table rewrite.
SET lock_timeout = '5s';
ALTER TABLE message_push_outbox
    ADD COLUMN IF NOT EXISTS accepted_endpoint_fingerprints bytea[];
RESET lock_timeout;

-- A cancelled concurrent build can leave an invalid index with this name.
SELECT format('DROP INDEX CONCURRENTLY %I.%I;', current_schema(), index_class.relname)
FROM pg_class index_class
JOIN pg_index index_state ON index_state.indexrelid = index_class.oid
WHERE index_class.oid = to_regclass(format('%I.message_push_outbox_pending_expiry_idx', current_schema()))
  AND index_state.indrelid = 'message_push_outbox'::regclass
  AND NOT index_state.indisvalid
\gexec

-- Reject a name collision instead of recording a migration without its index.
DO $$
DECLARE
    existing_index regclass := to_regclass(format('%I.message_push_outbox_pending_expiry_idx', current_schema()));
BEGIN
    IF existing_index IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = existing_index
          AND indisvalid AND indisready
          AND pg_get_indexdef(indexrelid) = format(
              'CREATE INDEX message_push_outbox_pending_expiry_idx ON %I.message_push_outbox USING btree (expires_at, id) WHERE (processed_at IS NULL)',
              current_schema())
    ) THEN
        RAISE EXCEPTION 'message_push_outbox_pending_expiry_idx exists with an unexpected definition';
    END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS message_push_outbox_pending_expiry_idx
    ON message_push_outbox (expires_at, id)
    WHERE processed_at IS NULL;

INSERT INTO schema_migrations (version)
VALUES ('0054_message_push_dispatch')
ON CONFLICT (version) DO NOTHING;

SELECT pg_advisory_unlock(1515668809, 54);
