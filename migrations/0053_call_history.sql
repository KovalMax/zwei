CREATE TABLE IF NOT EXISTS call_history (
    call_id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    starter_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    started_at timestamptz NOT NULL,
    ended_at timestamptz NOT NULL CHECK (ended_at >= started_at),
    expires_at timestamptz CHECK (expires_at > started_at),
    outcome text NOT NULL CHECK (outcome IN ('answered', 'declined', 'cancelled', 'unanswered'))
);

CREATE INDEX IF NOT EXISTS call_history_conversation_idx
    ON call_history (conversation_id, started_at DESC, call_id DESC);
CREATE INDEX IF NOT EXISTS call_history_expiry_idx
    ON call_history (expires_at, call_id) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS call_history_users (
    call_id uuid NOT NULL REFERENCES call_history (call_id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    membership_joined_at timestamptz NOT NULL,
    invited boolean NOT NULL,
    duration_ms bigint CHECK (duration_ms >= 0),
    missed boolean NOT NULL,
    acknowledged_at timestamptz,
    PRIMARY KEY (call_id, user_id),
    CHECK (NOT missed OR (invited AND duration_ms IS NULL)),
    CHECK (missed OR acknowledged_at IS NULL)
);

CREATE INDEX IF NOT EXISTS call_history_users_account_idx ON call_history_users (user_id, call_id);
CREATE INDEX IF NOT EXISTS call_history_users_pending_idx ON call_history_users (user_id, call_id)
    WHERE missed AND acknowledged_at IS NULL;
