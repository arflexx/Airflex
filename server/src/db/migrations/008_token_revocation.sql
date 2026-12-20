-- Token revocation support for session JWTs.
--
-- POST /api/v1/auth/verify-otp issues a 7-day JWT with no way to invalidate
-- it before expiry — a stolen token stayed valid for up to 7 days no matter
-- what the account owner did. `token_version` gives us that: every session
-- JWT carries the version that was current when it was issued, and
-- POST /api/v1/auth/revoke bumps this column, immediately invalidating every
-- token issued before the bump (see middleware/authenticate.ts).
--
-- token_revocation table (issue #826): stores explicitly revoked token JTIs
-- so individual tokens can be invalidated without bumping token_version for
-- all sessions. The middleware checks this table by jti on every request.
--
-- Idempotent — safe to re-run.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;

-- Per-token revocation by JWT ID (jti) — issue #826.
-- A row here means the token with that jti is revoked regardless of its expiry.
CREATE TABLE IF NOT EXISTS token_revocation (
    jti         VARCHAR(128)  NOT NULL PRIMARY KEY,
    user_id     UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    revoked_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    -- The token's natural expiry — used by a cleanup job to prune rows that
    -- are past expiry and can never be presented again.
    expires_at  TIMESTAMPTZ   NOT NULL
);

-- Supports purging expired revocation rows:
-- DELETE FROM token_revocation WHERE expires_at < NOW()
CREATE INDEX IF NOT EXISTS idx_token_revocation_expires_at
    ON token_revocation (expires_at);

-- Supports per-user revocation listing and cascade-aware queries.
CREATE INDEX IF NOT EXISTS idx_token_revocation_user_id
    ON token_revocation (user_id);
