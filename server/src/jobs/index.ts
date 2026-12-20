/**
 * jobs/index.ts — Registers all job processors with the QueueService singleton.
 *
 * Import this module once during server startup (in src/index.ts).
 * After this module is loaded the QueueService is ready to process jobs.
 */

import { QueueService } from "./queue";
import { fundStellarAccountProcessor }    from "./processors/fund-stellar-account";
import { createVirtualAccountProcessor }  from "./processors/create-virtual-account";
import { sendNotificationProcessor }      from "./processors/send-notification";
import { verifyTradeDeliveryProcessor }   from "./processors/verify-trade-delivery";
import { processPaystackWebhookProcessor } from "./processors/process-paystack-webhook";
import { refundCancelledTradeProcessor }  from "./processors/refund-cancelled-trade";
import { processWithdrawalProcessor }     from "./processors/process-withdrawal";
import { generateDataExportProcessor, purgeExpiredDataExports } from "./processors/generate-data-export";
import { purgeExpiredAuditLogs }          from "./auditLogRetention";
import { schedule, ONE_DAY_MS, FIVE_MINUTES_MS } from "./cron";
import { expireTradeListings }            from "./expireTradeListings";
import {
  getRatesCacheTtlSeconds,
  getRatesPrewarmIntervalMs,
  prewarmExchangeRates,
} from "../services/exchangeRates";
import logger from "../utils/logger";
import { checkKycDocumentExpiry } from "./kycExpiry";
import {
  getVirtualAccountReconciliationIntervalMs,
  reconcileVirtualAccountBalances,
} from "./virtualAccountReconciliation";

/** Initialise the queue service and register all processors. */
export function initJobQueue(): void {
  // Connect to Redis (falls back to in-process queue if REDIS_URL is absent)
  QueueService.init();

  // Register typed processors
  QueueService.register("fund-stellar-account",    fundStellarAccountProcessor);
  QueueService.register("create-virtual-account",  createVirtualAccountProcessor);
  QueueService.register("send-notification",       sendNotificationProcessor);
  QueueService.register("verify-trade-delivery",   verifyTradeDeliveryProcessor);
  QueueService.register("process-paystack-webhook", processPaystackWebhookProcessor);
  QueueService.register("refund-cancelled-trade",  refundCancelledTradeProcessor);
  QueueService.register("process-withdrawal",      processWithdrawalProcessor);
  QueueService.register("generate-data-export",    generateDataExportProcessor);

  // Daily maintenance (issue #539)
  schedule({ name: "audit-log-retention",   intervalMs: ONE_DAY_MS, run: () => purgeExpiredAuditLogs() });
  schedule({ name: "data-export-cleanup",   intervalMs: ONE_DAY_MS, run: () => purgeExpiredDataExports() });
  schedule({ name: "kyc-document-expiry", intervalMs: ONE_DAY_MS, run: checkKycDocumentExpiry });

  // Trade listing expiry sweep (issue #842): flip open listings past their
  // expiry to 'expired' every 5 minutes.
  schedule({
    name: "trade-listing-expiry",
    intervalMs: FIVE_MINUTES_MS,
    run: () => expireTradeListings(),
  });

  // Exchange-rate cache pre-warm (issue #676): refresh every 55s — just under
  // the 60s cache TTL — so /api/v1/rates never serves from a cold cache.
  const prewarmIntervalMs = getRatesPrewarmIntervalMs();
  if (prewarmIntervalMs >= getRatesCacheTtlSeconds() * 1000) {
    logger.warn(
      { prewarmIntervalMs, ttlSeconds: getRatesCacheTtlSeconds() },
      "[rates] RATES_PREWARM_INTERVAL_MS is not shorter than RATES_CACHE_TTL_SECONDS — cache may go cold between refreshes"
    );
  }
  schedule({
    name: "exchange-rate-prewarm",
    intervalMs: prewarmIntervalMs,
    initialDelayMs: 0,
    run: () => prewarmExchangeRates(),
  });

  // Virtual account balance reconciliation (issue #492). The Paystack API is
  // only available when credentials are configured; reconciliation itself is
  // read-only and safe to rerun for an already-reconciled interval.
  if (process.env["PAYSTACK_SECRET_KEY"]) {
    schedule({
      name: "virtual-account-reconciliation",
      intervalMs: getVirtualAccountReconciliationIntervalMs(),
      run: reconcileVirtualAccountBalances,
    });
  } else {
    logger.warn(
      "[virtual-account-reconciliation] PAYSTACK_SECRET_KEY not set — reconciliation job not scheduled"
    );
  }
}

// Re-export queue primitives so route/service files only import from here
export { QueueService } from "./queue";
export type { QueueName, Job } from "./queue";
export type { FundStellarAccountData }    from "./processors/fund-stellar-account";
export type { CreateVirtualAccountData }  from "./processors/create-virtual-account";
export type { SendNotificationData }      from "./processors/send-notification";
export type { VerifyTradeDeliveryData }   from "./processors/verify-trade-delivery";
export type { RefundCancelledTradeData }  from "./processors/refund-cancelled-trade";
export type { ProcessWithdrawalData }     from "./processors/process-withdrawal";
export type { GenerateDataExportData }    from "./processors/generate-data-export";
