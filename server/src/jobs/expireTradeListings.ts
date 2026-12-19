import pool from "../db";
import logger from "../utils/logger";

/**
 * Marks every open trade listing whose expiry has passed as 'expired'.
 *
 * Idempotent: the `status = 'open'` guard means a row is only ever moved once,
 * so concurrent runs on several replicas are safe.
 */
export async function expireTradeListings(): Promise<{ expired: number }> {
  const result = await pool.query(
    `UPDATE trade_offers
        SET status = 'expired', updated_at = NOW()
      WHERE status = 'open'
        AND expires_at < NOW()`
  );
  const expired = result.rowCount ?? 0;
  if (expired > 0) {
    logger.info({ expired }, "[trade-expiry] listings marked expired");
  }
  return { expired };
}
