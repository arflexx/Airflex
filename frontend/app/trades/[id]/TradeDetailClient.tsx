"use client";

import { useState, useEffect, useCallback, useContext, useRef } from "react";
import { useTranslations } from "next-intl";
import type { TradeOffer } from "../../../../server/src/types/trade";
import { getToken, getUser, isAuthenticated } from "../../lib/auth";
import { ApiError, apiFetch } from "../../../lib/apiFetch";
import {
  AccountMismatchError,
  SessionKeyMissingError,
  UnlockFailedError,
  ensureSessionKey,
  signTransactionXdr,
} from "../../lib/signing";
import { clearSessionKey } from "../../lib/stellarSession";
import { Button } from "../../../components/ui/Button";
import { Badge, type BadgeStatusVariant } from "../../../components/ui/Badge";
import { Spinner } from "../../../components/ui/Spinner";
import { Card } from "../../../components/ui/Card";
import { Toast } from "../../../components/ui/Toast";
import { StellarExplorerLink } from "../../../components/StellarExplorerLink";
import {
  EscrowTransactionLink,
  shouldShowEscrowLink,
} from "../../../components/EscrowTransactionLink";
import { ToastContext } from "../../../components/ToastProvider";
import { DisputeModal } from "./dispute/DisputeModal";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatAssetType(raw: string): string {
  return raw
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

/** Maps a trade status to its Badge variant. */
function toBadgeVariant(status: TradeOffer["status"]): BadgeStatusVariant {
  switch (status) {
    case "Active":
      return "Open";
    case "Locked":
    case "Completed":
    case "Cancelled":
    case "Disputed":
      return status;
  }
}

function AssetBadge({ assetType }: { assetType: string }) {
  const isData = assetType.toUpperCase().includes("DATA");
  return (
    <span
      className={`inline-block rounded-full px-3 py-1 text-xs font-semibold tracking-wide ${
        isData
          ? "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"
          : "bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300"
      }`}
    >
      {formatAssetType(assetType)}
    </span>
  );
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 px-5 py-3.5">
      <dt className="shrink-0 text-xs font-medium text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="text-right text-sm font-semibold text-gray-900 dark:text-gray-100">{children}</dd>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Expiry countdown hook
// ---------------------------------------------------------------------------

interface CountdownResult {
  display: string;
  expired: boolean;
  urgent: boolean;
}

function useCountdown(expiresAt: string): CountdownResult {
  const calc = useCallback((): CountdownResult => {
    const diff = new Date(expiresAt).getTime() - Date.now();
    if (diff <= 0) return { display: "", expired: true, urgent: false };

    const totalSeconds = Math.floor(diff / 1000);
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;

    const parts: string[] = [];
    if (h > 0) parts.push(`${h}h`);
    parts.push(`${m}m`);
    parts.push(`${String(s).padStart(2, "0")}s`);

    return {
      display: parts.join(" "),
      expired: false,
      urgent: diff < 5 * 60 * 1000,
    };
  }, [expiresAt]);

  const [state, setState] = useState<CountdownResult>(calc);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    setState(calc());
    intervalRef.current = setInterval(() => {
      const next = calc();
      setState(next);
      if (next.expired && intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    }, 1000);
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [calc]);

  return state;
}

// ---------------------------------------------------------------------------
// Buy confirmation step
// ---------------------------------------------------------------------------

function ConfirmationPanel({ trade, txHash }: { trade: TradeOffer; txHash: string }) {
  const t = useTranslations("Trade");

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-col gap-6 rounded-2xl border border-green-200 bg-green-50 px-8 py-10 dark:border-green-800 dark:bg-green-900/20"
    >
      <div className="flex flex-col items-center gap-3 text-center">
        <span aria-hidden="true" className="text-5xl">✅</span>
        <h2 className="text-2xl font-extrabold text-gray-900 dark:text-gray-100">{t("purchaseConfirmed")}</h2>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          {t("fundsLocked", { asset: formatAssetType(trade.asset_type) })}
        </p>
      </div>

      <dl className="divide-y divide-green-100 rounded-xl border border-green-200 bg-white dark:divide-green-800 dark:border-green-800 dark:bg-gray-800">
        <DetailRow label={t("tradeId")}>
          <span className="break-all font-mono text-xs">{trade.id}</span>
        </DetailRow>
<DetailRow label={t("asset")}>{formatAssetType(trade.asset_type)}</DetailRow>
        <DetailRow label={t("amount")}>₦{trade.amount.toLocaleString()}</DetailRow>
        <DetailRow label={t("status")}>
          <Badge variant="Locked" />
        </DetailRow>
        {txHash && (
          <DetailRow label={t("escrowTx")}>
            <EscrowTransactionLink status="Locked" escrowTxHash={txHash} />
          </DetailRow>
        )}
      </dl>

      <a
        href="/"
        className="inline-flex items-center justify-center rounded-xl bg-violet-600 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-violet-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-900"
      >
        {t("backToMarketplace")}
      </a>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface BuyResponse {
  data?: TradeOffer & { escrow_tx_hash?: string };
  error?: string;
  code?: string;
}

interface PrepareBuyResponse {
  data?: { xdr: string; networkPassphrase: string; publicKey: string };
  error?: string;
  code?: string;
}

/**
 * Trade-specific error codes from `server/src/types/trade.ts` that the buy
 * flow (`buy/prepare` + `buy`) can return (issue #618). API consumers should
 * branch on `code` rather than parsing `error`, which may change wording.
 */
type BuyErrorCode =
  | "TRADE_NOT_FOUND"
  | "TRADE_NOT_AVAILABLE"
  | "TRADE_NO_LISTING"
  | "TRADE_SELF_BUY_FORBIDDEN";

interface Props {
  trade: TradeOffer;
}

export default function TradeDetailClient({ trade }: Props) {
  const t = useTranslations("Trade");
  const countdown = useCountdown(trade.expires_at);

  const [status, setStatus]               = useState<TradeOffer["status"]>(trade.status);
  const [authed, setAuthed]               = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [buying, setBuying]               = useState(false);
  const [buyError, setBuyError]           = useState<string | null>(null);
  const [txHash, setTxHash]               = useState<string | null>(null);
  const [confirmed, setConfirmed]         = useState(false);

  // Dispute state
  const [isDisputeOpen, setIsDisputeOpen] = useState(false);
  const [disputeFiled, setDisputeFiled]   = useState(trade.status === "Disputed");
  const [toast, setToast]                 = useState<{ message: string; type: "success" | "error" } | null>(null);

  const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";
  const escrowContractAddress =
    process.env.NEXT_PUBLIC_ESCROW_CONTRACT_ADDRESS ||
    "CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP";

  useEffect(() => {
    setAuthed(isAuthenticated());
    setCurrentUserId(getUser()?.id ?? null);
  }, []);

  const isSeller = !!currentUserId && currentUserId === trade.seller_id;
  const isBuyer  = !!currentUserId && currentUserId === trade.buyer_id;
  const isParticipant = isSeller || isBuyer;
  const isActive = status === "Active";
  const isLocked = status === "Locked";
  const canBuy   = authed && isActive && !countdown.expired && !isSeller;

  // Toast surface for buy-failure feedback (issue #612). Optional-chained:
  // falls back to the inline `buyError` banner alone if no <ToastProvider>
  // happens to be mounted above this tree.
  const toastCtx = useContext(ToastContext);

  /**
   * Optimistic trade status (issue #612) — following the `useOptimisticBalance`
   * pattern, this is a display-only value layered on top of the confirmed
   * `status`. The instant the buyer clicks "Buy" (`buying` flips true
   * synchronously, before any network round-trip), the status badge jumps to
   * "Locked" so the UI reflects acceptance immediately. If the request fails,
   * `buying` resets to `false` in `handleBuy`'s `finally` block and this
   * value snaps straight back to the still-unchanged confirmed `status` — an
   * automatic rollback with no extra state to get out of sync. All gating
   * logic (`isActive`, `isLocked`, `canBuy`, the dispute section, etc.) keeps
   * using the confirmed `status`, not this one, so the Buy button itself
   * stays mounted (disabled + spinner) for the duration of the request
   * instead of disappearing.
   */
  const displayStatus: TradeOffer["status"] = buying ? "Locked" : status;

  const RATING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
  const canRateSeller =
    isBuyer &&
    status === "Completed" &&
    Date.now() - new Date(trade.updated_at).getTime() < RATING_WINDOW_MS;

  // Render the opaque display handle — never the seller's UUID (issue #330).
  const sellerAlias = trade.seller_handle ?? "@airflex";

  /**
   * Maps a backend `code` (issue #618) to a user-facing message. Falls back
   * to the server-provided `error` string (or the generic purchase-failed
   * copy) for codes this component doesn't special-case, e.g. 401/422,
   * which are handled separately, or future codes the client predates.
   */
  function messageForBuyError(code: string | undefined, serverMessage: string | undefined): string {
    switch (code as BuyErrorCode | undefined) {
      case "TRADE_NOT_FOUND":
        return t("errorTradeNotFound");
      case "TRADE_NOT_AVAILABLE":
        return t("errorTradeNotAvailable");
      case "TRADE_NO_LISTING":
        return t("errorTradeNoListing");
      case "TRADE_SELF_BUY_FORBIDDEN":
        return t("errorSelfBuyForbidden");
      default:
        return serverMessage ?? t("purchaseFailed");
    }
  }

  /** Sends the user back through authentication, returning here afterwards. */
  function reauthenticate() {
    clearSessionKey();
    const returnTo = encodeURIComponent(`/trades/${trade.id}`);
    window.location.href = `/auth/signup?returnTo=${returnTo}`;
  }

  /**
   * Surfaces a buy failure both inline (existing `buyError` banner) and as a
   * toast (issue #612), and implicitly rolls the optimistic status badge back
   * — the caller's `finally` clears `buying`, which `displayStatus` already
   * derives from.
   */
  function failBuy(message: string) {
    setBuyError(message);
    toastCtx?.error(message);
  }

  /**
   * Buys the trade in three steps (Issue #342):
   *
   *   1. ask the server to build and simulate the escrow deposit
   *   2. sign it here, in the browser, with the key held in session memory
   *   3. send back only the signed envelope
   *
   * The secret key never enters a form field, a request body, or the DOM.
   */
  async function handleBuy() {
    if (!canBuy) return;

    // Optimistic UI (Issue #609): the status flips to "Locked" — this
    // domain's equivalent of "accepted" — the instant the user clicks, rather
    // than waiting for the full prepare → sign → submit round-trip. `status`
    // (not `trade.status`) is what the rest of the component renders from, so
    // this is purely local state; `previousStatus` lets any failure below
    // restore exactly what was on screen before the click.
    const previousStatus = status;
    setBuyError(null);
    setBuying(true);
    setStatus("Locked");

    /** Rolls the optimistic status back and surfaces the failure as a toast. */
    function rollback(message: string) {
      setStatus(previousStatus);
      setBuyError(message);
      setToast({ type: "error", message });
    }

    const token = getToken();
    if (!token) {
      setStatus(previousStatus);
      reauthenticate();
      return;
    }

    try {
      // 1. Build + simulate, server-side.
      const prepared = await apiFetch<PrepareBuyResponse>(
        `${apiUrl}/api/v1/trades/${trade.id}/buy/prepare`,
        { method: "POST" }
      );

      if (!prepared.data) {
        failBuy(prepared.error ?? t("purchaseFailed"));
        return;
      }

      // 2. Sign locally. The key lives in memory only, so it may need
      //    unlocking first — after a reload there is nothing cached.
      let signedXdr: string;
      try {
        await ensureSessionKey(apiUrl);
        signedXdr = await signTransactionXdr({
          xdr: prepared.data.xdr,
          networkPassphrase: prepared.data.networkPassphrase,
        });
      } catch (err) {
        if (err instanceof SessionKeyMissingError) {
          // The key lives in memory only, so a reload or a new tab lands here.
          // Re-authenticating is the way back in — there is nothing cached to
          // fall back on, by design.
          setStatus(previousStatus);
          reauthenticate();
          return;
        }
        if (err instanceof UnlockFailedError) {
          if (err.status === 401) {
            setStatus(previousStatus);
            reauthenticate();
            return;
          }
          failBuy(t("purchaseFailed"));
          return;
        }
        if (err instanceof AccountMismatchError) {
          failBuy(t("purchaseFailed"));
          return;
        }
        throw err;
      }

      // 3. Submit the signed envelope.
      const data = await apiFetch<BuyResponse>(`${apiUrl}/api/v1/trades/${trade.id}/buy`, {
        method: "POST",
        body: JSON.stringify({ signedXdr }),
      });

      setStatus("Locked");
      setTxHash(data.data?.escrow_tx_hash ?? "");
      setConfirmed(true);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setStatus(previousStatus);
        reauthenticate();
      } else if (error instanceof ApiError) {
        const data = error.data as { error?: string } | undefined;
        failBuy(data?.error ?? t("purchaseFailed"));
      } else {
        failBuy(t("networkError"));
      }
    } finally {
      setBuying(false);
    }
  }

  function handleDisputeSuccess() {
    setStatus("Disputed");
    setDisputeFiled(true);
    setToast({
      type: "success",
      message: "Dispute submitted successfully. An administrator will review within 24 hours.",
    });
  }

  function handleDisputeError(msg: string) {
    setToast({
      type: "error",
      message: msg,
    });
  }

  if (confirmed) {
    return <ConfirmationPanel trade={{ ...trade, status }} txHash={txHash ?? ""} />;
  }

  return (
    <article aria-labelledby="trade-heading">
      {/* Toast Notification */}
      {toast && (
        <div className="fixed top-6 right-6 z-50 max-w-md animate-fade-in">
          <Toast
            type={toast.type}
            message={toast.message}
            onClose={() => setToast(null)}
          />
        </div>
      )}

      {/* Page heading */}
      <div className="mb-8">
        <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-violet-500 dark:text-violet-400">
          {t("tradeOffer")}
        </p>
        <h1
          id="trade-heading"
          className="text-3xl font-extrabold tracking-tight text-gray-900 dark:text-gray-100"
        >
          {formatAssetType(trade.asset_type)}
        </h1>
        <p className="mt-1 font-mono text-xs text-gray-400 dark:text-gray-500 break-all">
          ID: {trade.id}
        </p>
      </div>

      {/* Summary card */}
<Card noPadding className="overflow-hidden">
        {/* Coloured header strip */}
        <div className="flex items-center justify-between gap-3 bg-violet-50 px-5 py-4 border-b border-violet-100 dark:bg-violet-900/20 dark:border-violet-800">
          <AssetBadge assetType={trade.asset_type} />
          <Badge variant={toBadgeVariant(displayStatus)} />
        </div>

        {/* Detail rows */}
        <dl className="divide-y divide-gray-50 dark:divide-gray-700">
          <DetailRow label={t("seller")}>{sellerAlias}</DetailRow>

          <DetailRow label={t("amount")}>
            <span className="text-2xl font-extrabold text-gray-900 dark:text-gray-100">
              ₦{trade.amount.toLocaleString()}
            </span>
          </DetailRow>

          <DetailRow label={t("expiresIn")}>
            <span
              className={
                countdown.expired
                  ? "text-red-600 dark:text-red-400"
                  : countdown.urgent
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-gray-900 dark:text-gray-100"
              }
              aria-live="polite"
              aria-label={t("timeRemaining", {
                time: countdown.expired ? t("expired") : countdown.display,
              })}
            >
              {countdown.expired ? t("expired") : countdown.display}
            </span>
          </DetailRow>

          <DetailRow label={t("expiresAt")}>
            {new Date(trade.expires_at).toLocaleString("en-NG", {
              day: "numeric",
              month: "short",
              year: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </DetailRow>

          <DetailRow label={t("listedOn")}>
            {new Date(trade.created_at).toLocaleString("en-NG", {
              day: "numeric",
              month: "short",
              year: "numeric",
            })}
          </DetailRow>

          {/* Escrow Contract Deep-Link (Issue #66) */}
          <DetailRow label="Escrow Contract">
            <StellarExplorerLink
              type="contract"
              value={escrowContractAddress}
            />
          </DetailRow>

          {/* Escrow Tx Deep-Link (Issue #332)
              Uses the live `status`, not `trade.status`, so a buyer who has
              just purchased sees the proof without a page reload. */}
          {shouldShowEscrowLink(status, trade.escrow_tx_hash) && (
            <DetailRow label="Escrow Transaction">
              <EscrowTransactionLink status={status} escrowTxHash={trade.escrow_tx_hash} />
            </DetailRow>
          )}
        </dl>
      </Card>

      {/* How it works */}
      <div className="mt-6 rounded-xl border border-violet-100 bg-violet-50 px-5 py-4 dark:border-violet-800 dark:bg-violet-900/20">
        <p className="text-xs font-semibold uppercase tracking-widest text-violet-600 dark:text-violet-400">
          {t("howItWorks")}
        </p>
        <ol className="mt-2 flex flex-col gap-1 text-sm text-violet-800 list-decimal list-inside dark:text-violet-300">
          <li>{t("step1")}</li>
          <li>{t("step2", { asset: formatAssetType(trade.asset_type) })}</li>
          <li>{t("step3")}</li>
        </ol>
      </div>

      {/* Buy error */}
      {buyError && (
        <div
          role="alert"
          className="mt-6 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400"
        >
          {buyError}
        </div>
      )}

      {/* CTA area */}
      <div className="mt-8 flex flex-col gap-3">
        {/* Buy button */}
        {authed && isActive && !isSeller && (
          <Button
            size="lg"
            variant="primary"
            onClick={handleBuy}
            disabled={buying || countdown.expired}
            isLoading={buying}
            loadingText="Processing purchase…"
            aria-label={
              countdown.expired
                ? t("offerExpiredAria")
                : t("buyAria", {
                    asset: formatAssetType(trade.asset_type),
                    amount: trade.amount.toLocaleString(),
                    seller: sellerAlias,
                  })
            }
          >
{countdown.expired ? t("offerExpired") : t("buyNow")}
          </Button>
        )}

        {!authed && isActive && !countdown.expired && (
          <a
            href={`/auth/signup?returnTo=${encodeURIComponent(`/trades/${trade.id}`)}`}
            className="inline-flex items-center justify-center rounded-xl bg-violet-600 px-6 py-3.5 text-base font-semibold text-white transition-colors hover:bg-violet-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2"
            aria-label={t("signInToBuyAria")}
          >
            {t("signInToBuy")}
          </a>
        )}

        {/* Dispute Section for Buyer and Seller (Issue #61) */}
        {isLocked && isParticipant && (
          <div className="flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50/50 p-4 dark:border-amber-800/40 dark:bg-amber-950/20">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  Trade in progress (Escrow locked)
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                  If the transaction cannot be completed, you may raise a dispute.
                </p>
              </div>

              {disputeFiled ? (
                <div className="flex flex-col items-end gap-1">
                  <Badge variant="Disputed">Dispute Filed</Badge>
                </div>
              ) : (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => setIsDisputeOpen(true)}
                  aria-label="Raise dispute for this locked trade"
                >
                  Raise Dispute
                </Button>
              )}
            </div>

            {disputeFiled && (
              <p className="text-xs text-rose-700 dark:text-rose-400 mt-1">
                An AirFlex administrator will review this dispute within 24 hours.
              </p>
            )}
          </div>
        )}

        {/* Status messages for other states */}
        {status === "Disputed" && !isLocked && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 dark:border-rose-800/60 dark:bg-rose-950/30">
            <div className="flex items-center gap-2">
              <Badge variant="Disputed">Dispute Filed</Badge>
            </div>
            <p className="text-xs text-rose-700 dark:text-rose-400 mt-1.5">
              This trade is under active review. An administrator will resolve it within 24 hours.
            </p>
          </div>
        )}

        {isSeller && isActive && (
          <p
            role="note"
            className="rounded-xl border border-gray-200 bg-gray-50 px-5 py-3 text-center text-sm text-gray-500 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400"
          >
            {t("yourListing")}
          </p>
        )}

        {!isActive && !isLocked && status !== "Disputed" && (
          <p
            role="note"
            className="rounded-xl border border-amber-200 bg-amber-50 px-5 py-3 text-center text-sm text-amber-700 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-400"
          >
{t("noLongerAvailable", { status: trade.status.toLowerCase() })}
          </p>
        )}

        {isActive && countdown.expired && (
          <p
            role="note"
            className="rounded-xl border border-red-200 bg-red-50 px-5 py-3 text-center text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400"
          >
            {t("offerHasExpired")}
          </p>
        )}

        {canRateSeller && (
          <a
            href={`/trades/${trade.id}/rate`}
            className="inline-flex items-center justify-center rounded-xl bg-violet-600 px-6 py-3.5 text-base font-semibold text-white transition-colors hover:bg-violet-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2"
          >
            Rate this seller
          </a>
        )}

        <Button
          variant="secondary"
          onClick={() => (window.location.href = "/")}
          className="mt-2"
        >
← {t("backToMarketplace")}
        </Button>
      </div>

      {/* Accessible Dispute Modal Dialog */}
      <DisputeModal
        isOpen={isDisputeOpen}
        onClose={() => setIsDisputeOpen(false)}
        tradeId={trade.id}
        onDisputeSuccess={handleDisputeSuccess}
        onError={handleDisputeError}
      />
    </article>
  );
}
