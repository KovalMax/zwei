BEGIN;
SELECT pg_advisory_xact_lock(1515149647,48);

-- Unwired v3 capacity state. Applying this migration does not change the
-- active session epoch or the behavior of any existing session.
CREATE TABLE IF NOT EXISTS browser_cookie_scopes (
    scope_id uuid PRIMARY KEY,
    secret_hash bytea NOT NULL CHECK (octet_length(secret_hash) = 32)
);

CREATE TABLE IF NOT EXISTS browser_cookie_reservations (
    scope_id uuid NOT NULL REFERENCES browser_cookie_scopes(scope_id),
    request_id uuid NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('password', 'invitation', 'setup', 'rotation')),
    browser_id uuid NOT NULL,
    generation uuid NOT NULL,
    deadline timestamptz NOT NULL,
    expired boolean NOT NULL DEFAULT false,
    prior_proof_hash bytea,
    proof_hash bytea CONSTRAINT browser_cookie_proof_once UNIQUE,
    PRIMARY KEY (scope_id, request_id),
    CHECK ((purpose = 'rotation') = (prior_proof_hash IS NOT NULL)),
    CHECK (octet_length(prior_proof_hash) = 32),
    CHECK (octet_length(proof_hash) = 32),
    CHECK (prior_proof_hash IS NULL OR prior_proof_hash <> proof_hash),
    CHECK (NOT expired OR proof_hash IS NULL)
);

-- Expired request IDs are tombstones, so a replay cannot reopen a
-- reservation. They are excluded from the bounded live-debit index.
CREATE INDEX IF NOT EXISTS browser_cookie_live_debits
    ON browser_cookie_reservations (scope_id) WHERE NOT expired;

CREATE UNIQUE INDEX IF NOT EXISTS browser_cookie_one_rotation_per_proof
    ON browser_cookie_reservations (prior_proof_hash) WHERE NOT expired;

INSERT INTO schema_migrations(version) VALUES ('0048_browser_cookie_scope_capacity') ON CONFLICT(version) DO NOTHING;
COMMIT;
