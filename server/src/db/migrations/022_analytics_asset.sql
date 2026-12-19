-- Migration 022: index supporting per-asset-type trade volume analytics (issue #824).
--
-- The existing idx_trade_offers_status_created_at (migration 012) covers
-- filtered list queries. Analytics queries that GROUP BY asset_type and
-- SUM(amount) across the full table need their own index to avoid a full
-- sequential scan of trade_offers on every dashboard load.
--
-- The composite index (asset_type, amount) lets Postgres use an Index Only
-- Scan for the GROUP BY / SUM in GET /admin/analytics?groupBy=asset — it
-- walks the index in asset_type order, reads amount without touching the
-- heap, and aggregates without a sort step. For typical trade volumes (up to
-- ~10 M rows) this reduces analytics query time from O(table size) to
-- O(index size).
--
-- The index also accelerates:
--   - COUNT(*) per asset_type (the tradeCount column in the response).
--   - Any future WHERE asset_type = $1 filter, e.g. filtering the timeseries
--     endpoint by a single asset.
--
-- Plain CREATE INDEX (not CONCURRENT) because the migration runner wraps each
-- file in a transaction. Idempotent via IF NOT EXISTS.
--
-- Reverse: down/022_analytics_asset.sql

CREATE INDEX IF NOT EXISTS idx_trade_offers_asset_amount
    ON trade_offers (asset_type, amount);
