ALTER TABLE users
    ADD COLUMN IF NOT EXISTS bio text NOT NULL DEFAULT '' CHECK (char_length(bio) <= 160),
    ADD COLUMN IF NOT EXISTS availability text NOT NULL DEFAULT 'online' CHECK (availability IN ('online','away','dnd','invisible')),
    ADD COLUMN IF NOT EXISTS dnd_until timestamptz,
    ADD COLUMN IF NOT EXISTS bubble_color text CHECK (bubble_color IN ('Mint','Sky','Lilac','Sand','Stone')),
    ADD COLUMN IF NOT EXISTS chat_background text CHECK (chat_background IN ('Dots','Plain','Mist')),
    ADD COLUMN IF NOT EXISTS avatar_jpeg bytea CHECK (octet_length(avatar_jpeg) <= 1048576);

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS avatar_jpeg bytea
    CHECK (kind = 'group' AND octet_length(avatar_jpeg) <= 1048576 OR avatar_jpeg IS NULL);

CREATE TABLE IF NOT EXISTS quiet_periods (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    PRIMARY KEY (user_id, started_at)
);
