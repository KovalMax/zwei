BEGIN;
SELECT pg_advisory_xact_lock(1515149647,47);

-- This release prepares epoch-aware validators. A later reviewed migration
-- must remove the rollout hold before changing the active epoch. Applying or
-- replaying this migration does not revoke or retag existing sessions.
CREATE TABLE IF NOT EXISTS browser_session_protocol (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    epoch smallint NOT NULL CHECK (epoch IN (2, 3)),
    CONSTRAINT browser_session_v3_rollout_blocked CHECK (epoch = 2)
);

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='0047_browser_session_epoch') THEN
        INSERT INTO browser_session_protocol (epoch) VALUES (2);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION prevent_browser_session_epoch_rollback() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.epoch >= OLD.epoch THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION 'the active browser session epoch cannot be reset' USING ERRCODE = 'check_violation';
END $$;

CREATE OR REPLACE TRIGGER browser_session_epoch_forward_only
    BEFORE UPDATE OR DELETE ON browser_session_protocol
    FOR EACH ROW EXECUTE FUNCTION prevent_browser_session_epoch_rollback();

ALTER TABLE browser_auth_heads
    ADD COLUMN IF NOT EXISTS protocol_epoch smallint NOT NULL DEFAULT 2 CHECK (protocol_epoch IN (2, 3));

CREATE OR REPLACE FUNCTION guard_browser_session_epoch() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    active_epoch smallint;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.protocol_epoch <> OLD.protocol_epoch THEN
            RAISE EXCEPTION 'a browser head cannot change protocol epoch' USING ERRCODE = 'check_violation';
        END IF;
        IF (NEW.generation, NEW.user_id, NEW.current_refresh_hash) IS NOT DISTINCT FROM
           (OLD.generation, OLD.user_id, OLD.current_refresh_hash) THEN
            RETURN NEW;
        END IF;
    END IF;
    -- Revocation and cleanup can still retire an old head.
    IF NEW.current_refresh_hash IS NULL THEN
        RETURN NEW;
    END IF;
    -- Hold the protocol row until commit. A cutover either waits for this
    -- issuance/rotation or wins first and makes this transaction roll back.
    SELECT epoch INTO active_epoch FROM browser_session_protocol WHERE singleton FOR SHARE;
    IF active_epoch IS DISTINCT FROM NEW.protocol_epoch THEN
        RAISE EXCEPTION 'browser head protocol epoch is inactive' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER browser_head_protocol_epoch
    BEFORE INSERT OR UPDATE OF protocol_epoch, generation, user_id, current_refresh_hash ON browser_auth_heads
    FOR EACH ROW EXECUTE FUNCTION guard_browser_session_epoch();

INSERT INTO schema_migrations(version) VALUES ('0047_browser_session_epoch') ON CONFLICT(version) DO NOTHING;
COMMIT;
