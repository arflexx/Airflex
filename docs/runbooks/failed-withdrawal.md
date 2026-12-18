# Runbook: Handling Failed Withdrawals

This runbook describes how on-call operators diagnose, re-queue, or refund
withdrawal jobs that fail repeatedly.

## 1. Identify the Failure in Logs

1. Locate the failed withdrawal job ID or user ID from alerts, Sentry, or the
   structured server logs:
   ```bash
   # Search structured logs for withdrawal job failures
   kubectl logs -l app=airflex-server --since=1h | grep -i "withdrawal" | grep -i "error\|failed"
   ```
2. Inspect the database record for the withdrawal to confirm its current status,
   retry count, and failure reason:
   ```sql
   SELECT id, user_id, amount, destination, status, failure_reason, retry_count, updated_at
   FROM withdrawals
   WHERE id = '<withdrawal_id>';
   ```
3. Classify the failure:
   - **Transient failure** (e.g. Stellar RPC timeout, Paystack 5xx, temporary
     network outage): safe to re-queue.
   - **Permanent / unrecoverable failure** (e.g. invalid destination account,
     closed bank account, insufficient Soroban account trustline): proceed to
     Section 3 (Refund).

## 2. Manually Re-Queue the Withdrawal Job

Before re-queuing, verify on Stellar Explorer or the Paystack dashboard that the
payout was **not** already settled on-chain or at the bank to prevent double
payouts.

1. Reset the withdrawal status to `pending` and clear the stale lock/error:
   ```sql
   UPDATE withdrawals
   SET status = 'pending',
       failure_reason = NULL,
       retry_count = 0,
       updated_at = NOW()
   WHERE id = '<withdrawal_id>'
     AND status = 'failed';
   ```
2. Trigger the withdrawal worker or re-enqueue the job via the admin/worker CLI:
   ```bash
   npm --prefix server run worker:withdrawals -- --requeue <withdrawal_id>
   ```
3. Monitor the worker logs until the job transitions to `completed` and verify
   the transaction hash / transfer reference is recorded.

## 3. Refund if Unrecoverable

If the failure is permanent (or the payout cannot be completed after retries):

1. Confirm no funds left the treasury/escrow account for `<withdrawal_id>`.
2. In a single database transaction, mark the withdrawal as `refunded` and
   credit the user's available balance back:
   ```sql
   BEGIN;

   UPDATE withdrawals
   SET status = 'refunded',
       failure_reason = '<documented_reason>',
       updated_at = NOW()
   WHERE id = '<withdrawal_id>'
     AND status = 'failed';

   UPDATE wallets
   SET available_balance = available_balance + (
     SELECT amount FROM withdrawals WHERE id = '<withdrawal_id>'
   ),
       updated_at = NOW()
   WHERE user_id = (
     SELECT user_id FROM withdrawals WHERE id = '<withdrawal_id>'
   );

   COMMIT;
   ```
3. Notify the affected user via support / `admin_alert` SSE event explaining why
   the withdrawal failed and confirming their balance has been restored.
4. Record the incident ID, withdrawal ID, and root cause in the on-call log.
