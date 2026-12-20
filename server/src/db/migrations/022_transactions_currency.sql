-- Migration 022: add currency column to transactions table (issue #816).
--
-- Every wallet transaction is implicitly in Nigerian Naira (NGN). Making that
-- explicit as a column:
--   • Makes the denomination unambiguous for any future multi-currency work.
--   • Allows the wallet service and downstream consumers to assert and filter
--     by currency without relying on application-layer convention.
--
-- The DEFAULT 'NGN' means existing rows and new inserts that omit the column
-- both get the correct value without a backfill step. NOT NULL ensures no row
-- can ever lack a currency after this migration runs.
--
-- Idempotent — safe to re-run.

ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS currency VARCHAR(10) NOT NULL DEFAULT 'NGN';

-- Partial index to support filtering non-NGN transactions once multi-currency
-- support is added. Zero cost on a homogeneous NGN dataset.
CREATE INDEX IF NOT EXISTS idx_transactions_currency
    ON transactions (currency)
    WHERE currency <> 'NGN';
