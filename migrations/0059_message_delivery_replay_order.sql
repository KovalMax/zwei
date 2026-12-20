-- A waiting migration runner could hold a snapshot that blocks the other
-- runner's concurrent index build. Fail fast and let psql release the session
-- lock on exit, including when a statement fails.
DO $$
BEGIN
    IF NOT pg_try_advisory_lock(1515668809, 59) THEN
        RAISE EXCEPTION '0059_message_delivery_replay_order is already running'
            USING HINT = 'Rerun the migration after the other runner exits.';
    END IF;
END $$;

-- Add the column and install its default atomically without a table rewrite.
-- Both send paths insert delivery rows under the conversation lock, so the
-- sequence orders new rows within a conversation even with older binaries.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
DECLARE
    existing_column record;
BEGIN
    SELECT data_type, column_default INTO existing_column
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'message_delivery'
      AND column_name = 'replay_order';

    IF FOUND THEN
        IF existing_column.data_type <> 'bigint'
           OR existing_column.column_default IS DISTINCT FROM 'nextval(''message_delivery_replay_order_seq''::regclass)' THEN
            RAISE EXCEPTION 'message_delivery.replay_order exists with an unexpected definition';
        END IF;
        RETURN;
    END IF;

    CREATE SEQUENCE message_delivery_replay_order_seq AS bigint CACHE 1;
    ALTER TABLE message_delivery ADD COLUMN replay_order bigint;
    ALTER TABLE message_delivery ALTER COLUMN replay_order
        SET DEFAULT nextval('message_delivery_replay_order_seq'::regclass);
    ALTER SEQUENCE message_delivery_replay_order_seq OWNED BY message_delivery.replay_order;
END $$;
COMMIT;

-- Assign negative positions ahead of new rows. The running maximum preserves
-- conversation sequence through historical timestamp inversions while keeping
-- the time order across conversations where possible. One atomic update makes
-- a retry safe, and the final predicate rechecks concurrent delivery marks.
BEGIN;
SET LOCAL lock_timeout = '5s';
WITH legacy AS (
    SELECT delivery.message_id, delivery.device_id, message.conversation_id, message.sequence,
           max(message.created_at) OVER (
               PARTITION BY message.conversation_id ORDER BY message.sequence
               ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
           ) AS activity
    FROM message_delivery delivery
    JOIN messages message ON message.id = delivery.message_id
    WHERE delivery.delivered_at IS NULL AND delivery.replay_order IS NULL
), positioned AS (
    SELECT message_id, device_id,
           -row_number() OVER (ORDER BY activity DESC, conversation_id DESC, sequence DESC, device_id DESC) AS position
    FROM legacy
)
UPDATE message_delivery delivery
SET replay_order = positioned.position
FROM positioned
WHERE delivery.message_id = positioned.message_id
  AND delivery.device_id = positioned.device_id
  AND delivery.delivered_at IS NULL
  AND delivery.replay_order IS NULL;
COMMIT;

-- Recover an interrupted concurrent build on the queue table. Reject any
-- remaining name collision instead of recording a migration without its index.
SELECT format('DROP INDEX CONCURRENTLY %I.%I;', current_schema(), index_class.relname)
FROM pg_class index_class
JOIN pg_index index_state ON index_state.indexrelid = index_class.oid
WHERE index_class.oid = to_regclass(format('%I.message_delivery_device_replay_idx', current_schema()))
  AND index_state.indrelid = 'message_delivery'::regclass
  AND NOT index_state.indisvalid
\gexec

DO $$
DECLARE
    existing_index regclass := to_regclass(format('%I.message_delivery_device_replay_idx', current_schema()));
BEGIN
    IF existing_index IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_index
        WHERE indexrelid = existing_index
          AND indisvalid AND indisready
          AND pg_get_indexdef(indexrelid) = format(
              'CREATE INDEX message_delivery_device_replay_idx ON %I.message_delivery USING btree (device_id, replay_order, message_id) WHERE (delivered_at IS NULL)',
              current_schema())
    ) THEN
        RAISE EXCEPTION 'message_delivery_device_replay_idx exists with an unexpected definition';
    END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS message_delivery_device_replay_idx
    ON message_delivery (device_id, replay_order, message_id)
    WHERE delivered_at IS NULL;

INSERT INTO schema_migrations (version)
VALUES ('0059_message_delivery_replay_order')
ON CONFLICT (version) DO NOTHING;

SELECT pg_advisory_unlock(1515668809, 59);
