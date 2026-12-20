-- Reverses migration 022_transactions_currency.sql.
--
-- Drops the partial currency index and the currency column on transactions.
-- Every row was NGN by convention before the column existed, so no data that
-- cannot be re-derived is lost.

DROP INDEX IF EXISTS idx_transactions_currency;

ALTER TABLE transactions
    DROP COLUMN IF EXISTS currency;
