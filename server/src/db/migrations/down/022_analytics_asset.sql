-- Reverse migration 022: drop the per-asset analytics index.
DROP INDEX IF EXISTS idx_trade_offers_asset_amount;
