-- Migration 023: analytics_events table with unique constraint on
-- (event_type, user_id, created_at) to prevent duplicate events from
-- skewing metrics (issue #818).
--
-- Without this constraint a retry or a double-submit at the client can insert
-- two rows for the same user action at the same timestamp, inflating counts
-- in every analytics aggregate. The unique index converts a duplicate insert
-- into a Postgres unique-violation (SQLSTATE 23505), which the route handler
-- catches and maps to HTTP 409 Conflict so callers can detect and discard the
-- duplicate rather than silently succeeding.
--
-- Column choices:
--   event_type  — logical event name, e.g. "trade.viewed", "kyc.started"
--   user_id     — the acting user (NULL for anonymous / platform events)
--   created_at  — timestamp truncated to seconds so sub-second retries within
--                 the same wall-clock second are deduplicated
--
-- Reverse: down/023_analytics_event_index.sql

CREATE TABLE IF NOT EXISTS analytics_events (
    id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type  VARCHAR(64)  NOT NULL,
    user_id     UUID         REFERENCES users(id) ON DELETE SET NULL,
    metadata    JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Unique constraint: one event per (type, user, second).
-- date_trunc('second', ...) rounds sub-second timestamps down to the nearest
-- second so a client that fires two requests within the same second is
-- deduplicated, while two distinct events a second apart are both accepted.
CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_events_unique
    ON analytics_events (event_type, user_id, date_trunc('second', created_at));

-- Fast listing by user and by event type (dashboard queries).
CREATE INDEX IF NOT EXISTS idx_analytics_events_user
    ON analytics_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_events_type
    ON analytics_events (event_type, created_at DESC);
