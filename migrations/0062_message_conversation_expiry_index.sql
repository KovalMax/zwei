-- Fail fast so a competing runner cannot hold a snapshot that blocks the
-- concurrent build. psql releases the session lock on exit after any failure.
DO $$
BEGIN
    IF NOT pg_try_advisory_lock(1515668809, 62) THEN
        RAISE EXCEPTION '0062_message_conversation_expiry_index is already running'
            USING HINT = 'Rerun the migration after the other runner exits.';
    END IF;
END $$;

-- Reuse the expected definition across the checks surrounding concurrent DDL.
SELECT set_config('zwei.migration_0062_indexdef', format(
    'CREATE INDEX messages_conversation_expiry_idx ON %I.messages USING btree (conversation_id, expires_at) WHERE (expires_at IS NOT NULL)',
    current_schema()), false);

-- Validate the definition before recovering an invalid same-name index.
DO $$
DECLARE
    existing_index regclass := to_regclass(format('%I.messages_conversation_expiry_idx', current_schema()));
BEGIN
    IF existing_index IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = existing_index AND indrelid = 'messages'::regclass
          AND pg_get_indexdef(indexrelid) = current_setting('zwei.migration_0062_indexdef')
    ) THEN
        RAISE EXCEPTION 'messages_conversation_expiry_idx exists with an unexpected definition';
    END IF;
END $$;

SELECT format('DROP INDEX CONCURRENTLY %I.%I;', current_schema(), index_class.relname)
FROM pg_class index_class
JOIN pg_index index_state ON index_state.indexrelid = index_class.oid
WHERE index_class.oid = to_regclass(format('%I.messages_conversation_expiry_idx', current_schema()))
  AND index_state.indrelid = 'messages'::regclass
  AND pg_get_indexdef(index_state.indexrelid) = current_setting('zwei.migration_0062_indexdef')
  AND NOT (index_state.indisvalid AND index_state.indisready)
\gexec

-- Skip an index that passed validation. A conflicting creation during the
-- concurrent build must fail before recording the migration version.
SELECT 'CREATE INDEX CONCURRENTLY messages_conversation_expiry_idx
    ON messages (conversation_id, expires_at) WHERE expires_at IS NOT NULL;'
WHERE to_regclass(format('%I.messages_conversation_expiry_idx', current_schema())) IS NULL
\gexec

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = to_regclass(format('%I.messages_conversation_expiry_idx', current_schema()))
          AND indrelid = 'messages'::regclass AND indisvalid AND indisready
          AND pg_get_indexdef(indexrelid) = current_setting('zwei.migration_0062_indexdef')
    ) THEN
        RAISE EXCEPTION 'messages_conversation_expiry_idx is missing, invalid, or has an unexpected definition';
    END IF;

    INSERT INTO schema_migrations (version)
    VALUES ('0062_message_conversation_expiry_index')
    ON CONFLICT (version) DO NOTHING;
END $$;

SELECT pg_advisory_unlock(1515668809, 62);
