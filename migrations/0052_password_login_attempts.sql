CREATE TABLE password_login_attempts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_key bytea NOT NULL CHECK (octet_length(source_key) = 32),
    email_key bytea NOT NULL CHECK (octet_length(email_key) = 32),
    occurred_at timestamptz NOT NULL
);
