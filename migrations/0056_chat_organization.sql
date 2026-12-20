BEGIN;

CREATE TABLE IF NOT EXISTS favorite_people (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    contact_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    position bigint GENERATED ALWAYS AS IDENTITY,
    PRIMARY KEY (user_id, contact_id),
    CHECK (user_id <> contact_id)
);
CREATE INDEX IF NOT EXISTS favorite_people_contact_idx ON favorite_people (contact_id);

CREATE TABLE IF NOT EXISTS conversation_pins (
    user_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    position bigint GENERATED ALWAYS AS IDENTITY,
    PRIMARY KEY (user_id, conversation_id),
    FOREIGN KEY (conversation_id, user_id)
        REFERENCES conversation_members(conversation_id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS conversation_pins_conversation_idx ON conversation_pins (conversation_id);

-- Enforce cleanup even when an older chat instance performs the mutation.
CREATE OR REPLACE FUNCTION unpin_archived_conversation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM conversation_pins WHERE conversation_id = NEW.conversation_id AND user_id = NEW.user_id;
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER unpin_archived AFTER INSERT ON conversation_archives
    FOR EACH ROW EXECUTE FUNCTION unpin_archived_conversation();

CREATE OR REPLACE FUNCTION clear_lost_membership_preferences() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.active THEN
        RETURN NULL;
    END IF;
    DELETE FROM conversation_pins WHERE conversation_id = OLD.conversation_id AND user_id = OLD.user_id;

    -- Serialize concurrent losses of different shared groups before rechecking access.
    PERFORM 1 FROM favorite_people
        WHERE user_id = OLD.user_id OR contact_id = OLD.user_id
        ORDER BY user_id, contact_id FOR UPDATE;
    DELETE FROM favorite_people f
    WHERE (f.user_id = OLD.user_id OR f.contact_id = OLD.user_id)
      AND NOT EXISTS (
          SELECT 1 FROM conversation_members me
          JOIN conversation_members peer USING (conversation_id)
          WHERE me.user_id = f.user_id AND peer.user_id = f.contact_id AND me.active AND peer.active
      );
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER clear_lost_membership AFTER UPDATE OF active OR DELETE ON conversation_members
    FOR EACH ROW WHEN (OLD.active) EXECUTE FUNCTION clear_lost_membership_preferences();

INSERT INTO schema_migrations (version) VALUES ('0056_chat_organization') ON CONFLICT DO NOTHING;
COMMIT;
