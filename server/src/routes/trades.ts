import { Router, type Request, type Response } from "express";
import { v4 as uuidv4 } from "uuid";
import { SpanStatusCode } from "@opentelemetry/api";
import { asStroops, fromStroops, toStroops } from "@airflex/shared/units";
import pool from "../db";
import { cache } from "../services/cache";
import logger from "../utils/logger";
import {
  setTradeAttributes,
  TRADE_ATTRIBUTES,
  withSpan,
  withTradeSpan,
  type TradeStage,
} from "../telemetry";
import { authenticate, optionalAuthenticate, AuthenticatedRequest } from "../middleware/authenticate";
import { validate } from "../middleware/validate";
import {
  createListing,
  buildEscrowDepositXdr,
  submitSignedTransaction,
} from "../services/stellar";
import {
  triggerVerification,
  VerificationError,
} from "../services/tradeVerification";
import { NotificationService } from "../services/notifications";
import { asyncHandler } from "../utils/asyncHandler";
import { TradeErrorCode, type TradeOffer } from "../types/trade";
import { rateLimitTrade } from "../middleware/rateLimitTrade";
import { isKnownContract, ESCROW_CONTRACT_ID } from "../config/contracts";
import {
  createTradeSchema,
  buyTradeSchema,
  paginationSchema,
  createRatingSchema,
  disputeSchema,
  type CreateTradeInput,
  type BuyTradeInput,
  type CreateRatingInput,
  type DisputeInput,
} from "../schemas";

/**
 * A trade as it appears in the public listing feed. `seller_id` is deliberately
 * omitted — a listing represents its seller only by an opaque `seller_handle`,
 * so cards cannot be correlated back to a UUID (issue #330).
 */
export type PublicTradeOffer = Omit<TradeOffer, "seller_id"> & {
  seller_handle: string | null;
};

const router = Router();

/**
 * Runs a trade lifecycle handler inside its stage span (issue #482).
 *
 * The span carries the trade id from the URL (when there is one), the
 * caller's user id and the HTTP status the request ended with. Thrown errors
 * are recorded by `withTradeSpan`; requests the handler rejects itself
 * (a 4xx/5xx response, no throw) get a `trade.rejected` event so they are
 * visible in the trace too.
 */
function tracedStage(
  stage: TradeStage,
  handler: (req: Request, res: Response) => Promise<void>
) {
  return (req: Request, res: Response): Promise<void> =>
    withTradeSpan(
      stage,
      {
        tradeId: req.params["id"],
        userId: (req as unknown as AuthenticatedRequest).user?.sub,
      },
      async (span) => {
        // Correlate the span with the request's X-Request-Id (issue #481).
        // Read from res.locals as well as the async context, because body
        // parsing can run the handler outside the context the requestId
        // middleware opened.
        const requestId = res.locals["requestId"] as string | undefined;
        if (requestId) span.setAttribute(TRADE_ATTRIBUTES.requestId, requestId);

        await handler(req, res);

        span.setAttribute("http.response.status_code", res.statusCode);
        if (res.statusCode >= 400) {
          span.addEvent("trade.rejected", {
            "http.response.status_code": res.statusCode,
          });
        }
        if (res.statusCode >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
      }
    );
}

// ---------------------------------------------------------------------------
// GET /api/v1/trades
// ---------------------------------------------------------------------------

/**
 * Cache namespace for the marketplace listing feed (issue #76). Every
 * filter/pagination combination is cached under this namespace's current
 * generation, so `invalidateTradesListCache()` can expire every variant at
 * once (new trade created, or an existing trade's status changes) without
 * the underlying RESP client needing pattern-based deletion.
 */
const TRADES_LIST_CACHE_NAMESPACE = "trades:list";
const TRADES_LIST_CACHE_TTL_SECONDS = 30;

/**
 * Exported so other routes that change a trade's status outside this file
 * (e.g. admin dispute resolution in routes/admin.ts) can invalidate the same
 * cache namespace instead of duplicating the cache key logic.
 */
export async function invalidateTradesListCache(): Promise<void> {
  try {
    await cache.bumpVersion(TRADES_LIST_CACHE_NAMESPACE);
  } catch (err) {
    // Cache invalidation is best-effort — a stale listing for up to the TTL
    // window is acceptable, but a cache error must never fail the request
    // that triggered it (trade creation / status change).
    logger.warn(
      { err: (err as Error).message },
      "[trades] Failed to invalidate trades list cache"
    );
  }
}

router.get(
  "/",
  async (req, res) => {
    const parsed = paginationSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid query parameters",
        code: TradeErrorCode.INVALID_QUERY,
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const { page, limit, assetType, carrier, minAmount, maxAmount } = parsed.data;
    const offset = (page - 1) * limit;

    // Redis-backed cache for this high-traffic read endpoint (issue #76).
    // Keyed by the serialised query params plus the namespace's current
    // generation, so any create/status-change invalidates every variant.
    const cacheVersion = await cache.getVersion(TRADES_LIST_CACHE_NAMESPACE);
    const cacheKey = `${TRADES_LIST_CACHE_NAMESPACE}:v${cacheVersion}:${JSON.stringify({
      page,
      limit,
      assetType: assetType ?? null,
      carrier: carrier ?? null,
      minAmount: minAmount ?? null,
      maxAmount: maxAmount ?? null,
    })}`;

    const cached = await cache.get(cacheKey);
    if (cached !== null) {
      logger.debug({ key: cacheKey }, "[trades] list cache hit");
      try {
        res.status(200).json(JSON.parse(cached));
        return;
      } catch {
        // Corrupt cache entry — fall through and recompute from the DB.
      }
    }
    logger.info({ key: cacheKey }, "[trades] list cache miss");

    const whereConditions: string[] = ["t.status = 'Active'", "t.expires_at > NOW()"];
    const queryParams: unknown[] = [];

    if (carrier && carrier.trim()) {
      queryParams.push(`${carrier.trim().toUpperCase()}%`);
      whereConditions.push(`t.asset_type ILIKE $${queryParams.length}`);
    }

    if (assetType && assetType.trim()) {
      queryParams.push(`%${assetType.trim().toUpperCase()}%`);
      whereConditions.push(`t.asset_type ILIKE $${queryParams.length}`);
    }

    if (minAmount !== undefined && !isNaN(minAmount)) {
      queryParams.push(minAmount);
      whereConditions.push(`t.amount >= $${queryParams.length}`);
    }

    if (maxAmount !== undefined && !isNaN(maxAmount)) {
      queryParams.push(maxAmount);
      whereConditions.push(`t.amount <= $${queryParams.length}`);
    }

    const whereClause = whereConditions.join(" AND ");

    const limitIndex = queryParams.length + 1;
    const offsetIndex = queryParams.length + 2;
    const selectParams = [...queryParams, limit, offset];

    const { rows: trades } = await pool.query<
      PublicTradeOffer & {
        seller_average_rating: number;
        seller_review_count: number;
      }
    >(
      `SELECT t.id,
              t.buyer_id,
              t.asset_type,
              t.amount,
              t.fee_amount,
              t.seller_net_amount,
              t.status,
              t.contract_listing_id,
              t.escrow_tx_hash,
              t.expires_at,
              t.created_at,
              t.updated_at,
              u.display_handle AS seller_handle,
              COALESCE(sr.avg_stars, 0)::float8 AS seller_average_rating,
              COALESCE(sr.review_count, 0)::int AS seller_review_count
       FROM trade_offers t
       LEFT JOIN users u ON u.id = t.seller_id
       LEFT JOIN LATERAL (
         SELECT AVG(stars)::numeric(4,2) AS avg_stars, COUNT(*)::int AS review_count
         FROM ratings
         WHERE reviewee_display_id = t.seller_id::text
       ) sr ON TRUE
       WHERE ${whereClause}
       ORDER BY t.created_at DESC
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      selectParams
    );

    const { rows: countRows } = await pool.query<{ count: string }>(
      `SELECT COUNT(*) FROM trade_offers t
       WHERE ${whereClause}`,
      queryParams
    );

    const total = parseInt(countRows[0]?.count ?? "0", 10);

    const responseBody = {
      data: trades,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };

    // Fire-and-forget: a cache write failure should never fail the request.
    void cache
      .set(cacheKey, JSON.stringify(responseBody), TRADES_LIST_CACHE_TTL_SECONDS)
      .catch((err: Error) =>
        logger.warn({ err: err.message, key: cacheKey }, "[trades] Failed to populate list cache")
      );

    res.status(200).json(responseBody);
  }
);

// ---------------------------------------------------------------------------
// POST /api/v1/trades  (authenticated)
// ---------------------------------------------------------------------------

router.post(
  "/",
  authenticate,
  // Dedicated per-user limit on trade creation, on top of the global
  // fraud-detection velocity check — prevents a single user from bursting
  // POST requests within the same window (issue #617 / #614).
  rateLimitTrade,
  validate(createTradeSchema),
  tracedStage("create", async (req, res) => {
    const { assetType, amount, expiresInHours, contractAddress } = req.body as CreateTradeInput;
    const { sub: sellerId, stellarPublicKey } = (req as unknown as AuthenticatedRequest).user;

    const rawIdempotencyKey = req.header("idempotency-key");
    const idempotencyKey = rawIdempotencyKey ? rawIdempotencyKey.trim() : null;
    const cacheKey = idempotencyKey ? `idempotency:trades:${sellerId}:${idempotencyKey}` : null;

    if (cacheKey) {
      const cached = await cache.get(cacheKey);
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as { status: number; body: unknown };
          res.status(parsed.status).json(parsed.body);
          return;
        } catch {
          // If parse fails, ignore corrupt cache entry and proceed
        }
      }
    }

    // KYC gate: a seller must be verified before they can list a trade. This
    // is checked here rather than only relying on the frontend, since the
    // frontend check can be bypassed by calling the API directly.
    const { rows: kycRows } = await pool.query<{ kyc_status: string | null }>(
      `SELECT kyc_status FROM users WHERE id = $1 LIMIT 1`,
      [sellerId]
    );

    if (!kycRows.length) {
      res.status(404).json({ error: "User not found", code: TradeErrorCode.USER_NOT_FOUND });
      return;
    }

    if (kycRows[0]!.kyc_status !== "verified") {
      res.status(403).json({
        error:
          "KYC verification is required before creating a trade listing. " +
          "Submit your KYC documents via POST /api/kyc/submit.",
        code: TradeErrorCode.KYC_REQUIRED,
      });
      return;
    }

    // Validate contract address if provided, otherwise use the known escrow contract.
    const targetContract = contractAddress ?? ESCROW_CONTRACT_ID;
    if (!isKnownContract(targetContract)) {
      res.status(400).json({
        error: "Unknown contract address. Only known deployed contract addresses are accepted.",
        code: TradeErrorCode.INVALID_QUERY,
      });
      return;
    }

    // Fetch seller's encrypted secret key from their wallet record
    const { rows: walletRows } = await pool.query<{
      stellar_secret_key: string;
    }>(
      `SELECT stellar_secret_key FROM wallets WHERE user_id = $1 LIMIT 1`,
      [sellerId]
    );

    if (!walletRows.length || !walletRows[0]?.stellar_secret_key) {
      res.status(400).json({ error: "Seller wallet not found", code: TradeErrorCode.WALLET_NOT_FOUND });
      return;
    }

    const expiresAt = new Date(
      Date.now() + expiresInHours * 60 * 60 * 1000
    );

    // `amount` arrived already in stroops: createTradeSchema validated it as a
    // positive integer and the client converted exactly once with toStroops()
    // (issue #292). It is forwarded to the contract unchanged — there is no
    // `* 1_000_000` here — so the contract and the seller agree exactly.
    const amountStroops = asStroops(amount);

    // Call Soroban create_listing — may throw if contract call fails
    const sellerSecretKey = walletRows[0].stellar_secret_key;
    const contractListingId = await withSpan(
      "trade.create.contract_listing",
      { "trade.asset_type": assetType },
      () =>
        createListing({
          sellerPublicKey: stellarPublicKey,
          sellerSecretKey,
          assetType,
          amountStroops,
          expiresAt,
        })
    );

    const tradeId = uuidv4();
    setTradeAttributes({ tradeId });

    // The platform ledger (`trade_offers`, wallets, `transactions`) is
    // denominated in naira, so the amount the seller quoted in naira is what is
    // stored; only the wire body and the escrow call speak stroops.
    const nairaAmount = fromStroops(amountStroops);
    const { rows } = await pool.query<TradeOffer>(
      `INSERT INTO trade_offers
         (id, seller_id, asset_type, amount, status, contract_listing_id, expires_at)
       VALUES ($1, $2, $3, $4, 'Active', $5, $6)
       RETURNING *`,
      [tradeId, sellerId, assetType, nairaAmount, contractListingId, expiresAt]
    );

    const responseBody = { data: rows[0] };
    setTradeAttributes({ status: rows[0]?.status });

    if (cacheKey) {
      // 24-hour TTL for idempotency key response
      await cache.set(
        cacheKey,
        JSON.stringify({ status: 201, body: responseBody }),
        24 * 60 * 60
      );
    }

    // A new Active listing just appeared — the marketplace listing cache
    // (issue #76) must not keep serving stale pre-creation results.
    await invalidateTradesListCache();

    res.status(201).json(responseBody);
  })
);

// ---------------------------------------------------------------------------
// GET /api/v1/trades/:id
// ---------------------------------------------------------------------------

/**
 * This route is intentionally public (no `authenticate`) so shared trade
 * links and SSR page loads work without a session — but that also means
 * anyone who knows (or guesses) a trade UUID could read it. `feeAmount` and
 * `sellerNetAmount` are the platform's internal financial breakdown for the
 * trade (fee taken, seller's net payout) and aren't shown anywhere in the
 * public UI, so they're now only included when the caller authenticates
 * (via `optionalAuthenticate`) as the trade's own buyer or seller. Every
 * other field (status, asset type, amount, buyer/seller ids, escrow tx hash)
 * stays public: they're either needed for the public trade page to render
 * at all, or — like the escrow transaction hash — already treated as public,
 * on-chain information elsewhere in this app (see the frontend's unguarded
 * "Escrow Transaction" explorer link).
 */
router.get(
  "/:id",
  optionalAuthenticate,
  async (req, res) => {
    const { id } = req.params;

    const { rows } = await pool.query<
      TradeOffer & { feeAmount: number | null; sellerNetAmount: number | null }
    >(
      `SELECT *, fee_amount AS "feeAmount", seller_net_amount AS "sellerNetAmount"
         FROM trade_offers WHERE id = $1`,
      [id]
    );

    if (!rows.length) {
      res.status(404).json({ error: "Trade offer not found", code: TradeErrorCode.TRADE_NOT_FOUND });
      return;
    }

    const trade = rows[0]!;
    const caller = (req as unknown as AuthenticatedRequest).user as
      | AuthenticatedRequest["user"]
      | undefined;
    const isParty =
      !!caller && (caller.sub === trade.seller_id || caller.sub === trade.buyer_id);

    if (isParty) {
      res.status(200).json({ data: trade });
      return;
    }

    const { feeAmount: _feeAmount, sellerNetAmount: _sellerNetAmount, ...publicTrade } = trade;
    res.status(200).json({ data: publicTrade });
  }
);

// ---------------------------------------------------------------------------
// Buy flow (Issue #342)
// ---------------------------------------------------------------------------

/**
 * Loads a trade and checks it can be bought by `buyerId`.
 *
 * Both halves of the buy flow run the same checks: `prepare` so the client is
 * not asked to sign a transaction that will be rejected, and `buy` because the
 * trade can be locked by someone else in between the two calls.
 *
 * @returns the trade, or null after having already written the error response
 */
async function loadBuyableTrade(
  id: string,
  buyerId: string,
  res: Response
): Promise<TradeOffer | null> {
  const { rows } = await pool.query<TradeOffer>(
    `SELECT * FROM trade_offers WHERE id = $1`,
    [id]
  );

  if (!rows.length) {
    res.status(404).json({ error: "Trade offer not found", code: TradeErrorCode.TRADE_NOT_FOUND });
    return null;
  }

  const trade = rows[0]!;

  if (trade.status !== "Active") {
    res.status(400).json({
      error: `Trade is not available for purchase (status: ${trade.status})`,
      code: TradeErrorCode.TRADE_NOT_AVAILABLE,
    });
    return null;
  }

  if (!trade.contract_listing_id) {
    res.status(400).json({
      error: "Trade has no associated contract listing",
      code: TradeErrorCode.TRADE_NO_LISTING,
    });
    return null;
  }

  if (trade.seller_id === buyerId) {
    res.status(400).json({
      error: "Seller cannot buy their own trade",
      code: TradeErrorCode.TRADE_SELF_BUY_FORBIDDEN,
    });
    return null;
  }

  return trade;
}

// ---------------------------------------------------------------------------
// POST /api/v1/trades/:id/buy/prepare  (authenticated)
// ---------------------------------------------------------------------------

/**
 * Returns the unsigned escrow deposit transaction for the buyer to sign
 * locally. No request body — everything needed is derived from the trade and
 * the authenticated session.
 */
router.post(
  "/:id/buy/prepare",
  authenticate,
  async (req, res) => {
    const { id } = req.params;
    const { sub: buyerId, stellarPublicKey } = (req as unknown as AuthenticatedRequest).user;

    const trade = await loadBuyableTrade(id!, buyerId, res);
    if (!trade) return;

    const { xdr: unsignedXdr, networkPassphrase } = await buildEscrowDepositXdr({
      buyerPublicKey: stellarPublicKey,
      listingId: trade.contract_listing_id!,
      // The deposit must match the listing exactly. `trade_offers.amount` is
      // stored in naira (the platform ledger's unit), so it is converted back
      // to stroops with the same shared helper the seller used (issue #292):
      // one explicit conversion, never a literal `* 1_000_000`.
      amountStroops: toStroops(Number(trade.amount)),
    });

    res.status(200).json({
      data: { xdr: unsignedXdr, networkPassphrase, publicKey: stellarPublicKey },
    });
  }
);

// ---------------------------------------------------------------------------
// POST /api/v1/trades/:id/buy  (authenticated)
// ---------------------------------------------------------------------------

router.post(
  "/:id/buy",
  authenticate,
  validate(buyTradeSchema),
  tracedStage("fund", async (req, res) => {
    const { id } = req.params;
    const { sub: buyerId, stellarPublicKey } = (req as unknown as AuthenticatedRequest).user;
    const { signedXdr } = req.body as BuyTradeInput;

    const trade = await loadBuyableTrade(id!, buyerId, res);
    if (!trade) return;

    // Submit the envelope the buyer signed in their browser. The secret key
    // itself never reaches this server.
    const txHash = await withSpan("trade.fund.submit_escrow_deposit", {}, () =>
      submitSignedTransaction({
        signedXdr,
        expectedSourceAccount: stellarPublicKey,
      })
    );

    // Lock the trade in the database
    const { rows: updated } = await pool.query<TradeOffer>(
      `UPDATE trade_offers
       SET status = 'Locked', buyer_id = $1, escrow_tx_hash = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [buyerId, txHash, id]
    );

    setTradeAttributes({ status: updated[0]?.status });

    // The listing just left the public "Active" feed — invalidate the
    // marketplace listing cache (issue #76) so it isn't served stale.
    await invalidateTradesListCache();

    // Notify the seller that their trade has been locked. Deliberately not
    // awaited: NotificationService only enqueues a `send-notification` job
    // (issue #678) and the queue worker talks to Termii, so the trade state
    // change never waits on SMS delivery.
    void NotificationService.send(trade.seller_id, "TRADE_LOCKED", {
      tradeId: id,
    });

    res.status(200).json({ data: updated[0] });
  })
);

// ---------------------------------------------------------------------------
// POST /api/v1/trades/:id/confirm-delivery  (authenticated — seller only)
// ---------------------------------------------------------------------------

/**
 * Seller calls this endpoint to signal that they have delivered the
 * airtime / data and the escrow payment should be released.
 *
 * The endpoint responds with 202 Accepted immediately. Verification and the
 * Soroban `release_payment` call run asynchronously in the background so the
 * seller's request never times out waiting for on-chain confirmation.
 *
 * Flow:
 *  1. Authenticate + validate trade ownership synchronously.
 *  2. Return 202 to the seller.
 *  3. tradeVerification.triggerVerification() runs in the background:
 *       - Calls release_payment on the escrow contract (up to 3 attempts).
 *       - On success: updates DB to Completed, notifies parties via SSE.
 *       - On failure: escalates to Disputed, fires SSE admin alert.
 */
router.post(
  "/:id/confirm-delivery",
  authenticate,
  tracedStage("release", async (req, res) => {
    const { id } = req.params;
    const { sub: sellerId } = (req as unknown as AuthenticatedRequest).user;

    try {
      // triggerVerification validates synchronously then fires async work.
      // That background work starts inside this span, so its release
      // attempts are recorded as children of it.
      await triggerVerification(id!, sellerId);
    } catch (err) {
      if (err instanceof VerificationError) {
        res.status(err.statusCode).json({
          error: err.message,
          code: err.code ?? TradeErrorCode.TRADE_INVALID_STATE,
        });
        return;
      }
      throw err; // Re-throw unexpected errors to global handler
    }

    res.status(202).json({
      message:
        "Delivery confirmation received. Payment release is being processed — " +
        "you will be notified via the event stream when complete.",
      tradeId: id,
    });
  })
);

// ---------------------------------------------------------------------------
// POST /api/v1/trades/:id/dispute  (authenticated — buyer or seller)
// ---------------------------------------------------------------------------

/**
 * Escalate a locked trade to Disputed status.
 * Both the buyer and seller of a locked trade have permission to dispute.
 */
router.post(
  "/:id/dispute",
  authenticate,
  validate(disputeSchema),
  asyncHandler(tracedStage("dispute", async (req, res) => {
    const { id } = req.params;
    const { sub: userId } = (req as unknown as AuthenticatedRequest).user;
    const { reason, details } = req.body as DisputeInput;

    // Fetch the trade offer
    const { rows: tradeRows } = await pool.query<TradeOffer>(
      `SELECT * FROM trade_offers WHERE id = $1`,
      [id]
    );

    if (!tradeRows.length) {
      res.status(404).json({ error: "Trade offer not found", code: TradeErrorCode.TRADE_NOT_FOUND });
      return;
    }

    const trade = tradeRows[0]!;

    // Viewer must be buyer or seller
    if (trade.seller_id !== userId && trade.buyer_id !== userId) {
      res.status(403).json({
        error: "Only the buyer or seller can dispute this trade",
        code: TradeErrorCode.TRADE_FORBIDDEN_DISPUTE,
      });
      return;
    }

    if (trade.status === "Disputed") {
      res.status(409).json({ error: "Trade is already disputed", code: TradeErrorCode.TRADE_ALREADY_DISPUTED });
      return;
    }

    if (trade.status !== "Locked") {
      res.status(400).json({
        error: `Only locked trades can be disputed (current status: ${trade.status})`,
        code: TradeErrorCode.TRADE_NOT_LOCKED,
      });
      return;
    }

    // Transition trade to Disputed
    const { rows: updated } = await pool.query<TradeOffer>(
      `UPDATE trade_offers
       SET status = 'Disputed', updated_at = NOW()
       WHERE id = $1 AND status = 'Locked'
       RETURNING *`,
      [id]
    );

    if (!updated.length) {
      res.status(409).json({
        error: "Trade is no longer in a locked state",
        code: TradeErrorCode.TRADE_STATE_CONFLICT,
      });
      return;
    }
    // Record the status the dispute moved the trade to on its stage span (issue #482).
    setTradeAttributes({ status: updated[0]?.status });

    // Status changed — invalidate the marketplace listing cache (issue #76).
    await invalidateTradesListCache();

    // Notify both participants (trade_dispute_opened, issue #490) and admins
    void NotificationService.notifyTradeDisputeOpened({
      tradeId: id,
      initiatorId: userId,
      counterpartyId: userId === trade.seller_id ? trade.buyer_id : trade.seller_id,
      reason: reason,
      details: details?.trim(),
    });
    void NotificationService.sendToAdmins("DISPUTE_FILED", {
      tradeId: id,
      reason: reason,
      ...(details ? { details: details.trim() } : {}),
    });

    res.status(200).json({
      message: "Trade successfully disputed. An admin will review within 24 hours.",
      data: updated[0],
    });
  }))
);

// ---------------------------------------------------------------------------
// POST /api/v1/trades/:id/cancel  (authenticated — seller only, issue #820)
// ---------------------------------------------------------------------------

/**
 * Seller cancels an Active trade they own. If the trade is Locked the buyer's
 * funds are still in escrow — the route still cancels the DB row and enqueues
 * a buyer notification; a separate on-chain refund job handles the escrow.
 */
router.post(
  "/:id/cancel",
  authenticate,
  tracedStage("cancel", async (req, res) => {
    const { id } = req.params;
    const { sub: sellerId } = (req as unknown as AuthenticatedRequest).user;

    const { rows: tradeRows } = await pool.query<TradeOffer>(
      `SELECT * FROM trade_offers WHERE id = $1 LIMIT 1`,
      [id]
    );

    if (!tradeRows.length) {
      res.status(404).json({ error: "Trade offer not found", code: TradeErrorCode.TRADE_NOT_FOUND });
      return;
    }

    const trade = tradeRows[0]!;

    if (trade.seller_id !== sellerId) {
      res.status(403).json({
        error: "Only the seller can cancel this trade",
        code: TradeErrorCode.TRADE_FORBIDDEN_DISPUTE,
      });
      return;
    }

    if (!["Active", "Locked"].includes(trade.status)) {
      res.status(400).json({
        error: `Only Active or Locked trades can be cancelled (current status: ${trade.status})`,
        code: TradeErrorCode.TRADE_NOT_AVAILABLE,
      });
      return;
    }

    const { rows: updated } = await pool.query<TradeOffer>(
      `UPDATE trade_offers
       SET status = 'Cancelled', updated_at = NOW()
       WHERE id = $1 AND status = ANY($2::text[])
       RETURNING *`,
      [id, ["Active", "Locked"]]
    );

    if (!updated.length) {
      res.status(409).json({
        error: "Trade status changed before cancellation could complete",
        code: TradeErrorCode.TRADE_STATE_CONFLICT,
      });
      return;
    }

    await invalidateTradesListCache();

    // Notify the buyer if one is present (Locked trade) — issue #820.
    if (trade.buyer_id) {
      void NotificationService.send(trade.buyer_id, "TRADE_SELLER_CANCELLED", {
        tradeId: id!,
      });
    }

    res.status(200).json({
      message: "Trade cancelled.",
      data: updated[0],
    });
  })
);

// ---------------------------------------------------------------------------
// POST /api/v1/trades/:id/rate  (authenticated — buyer only)
// ---------------------------------------------------------------------------

router.post(
  "/:id/rate",
  authenticate,
  validate(createRatingSchema),
  asyncHandler(async (req, res) => {
    const tradeId = req.params["id"];
    const { stars, comment } = req.body as CreateRatingInput;
    const { sub: reviewerId } = (req as AuthenticatedRequest).user;

    const { rows: trades } = await pool.query<TradeOffer>(
      `SELECT * FROM trade_offers WHERE id = $1 LIMIT 1`,
      [tradeId]
    );

    if (!trades.length) {
      res.status(404).json({ error: "Trade not found", code: TradeErrorCode.TRADE_NOT_FOUND });
      return;
    }

    const trade = trades[0]!;

    if (trade.status !== "Completed") {
      res.status(400).json({
        error: "Only completed trades can be rated",
        code: TradeErrorCode.TRADE_NOT_COMPLETED,
      });
      return;
    }

    if (trade.buyer_id !== reviewerId) {
      res.status(403).json({
        error: "Only the buyer can rate this trade",
        code: TradeErrorCode.TRADE_FORBIDDEN_RATE,
      });
      return;
    }

    // Resolve the seller's stable display identifier at rating creation time.
    // We capture it now so the rating remains retrievable even after the
    // seller's account is anonymised and their phone is replaced with a hash
    // (issue #362).  The display_id is the seller's phone (or the anonymised
    // hash if the account has already been scrubbed) — it never changes after
    // it is written here, giving the LATERAL join in GET /trades a stable key.
    const { rows: sellerRows } = await pool.query<{ phone: string }>(
      `SELECT phone FROM users WHERE id = $1 LIMIT 1`,
      [trade.seller_id]
    );

    // Fall back to the raw UUID text if the seller row has somehow been
    // removed — this should not happen due to FK CASCADE, but guards against
    // a split-second race between deletion and rating.
    const revieweeDisplayId =
      sellerRows[0]?.phone?.trim() || trade.seller_id;

    try {
      const { rows } = await pool.query(
        `INSERT INTO ratings (trade_id, reviewer_id, reviewee_id, reviewee_display_id, stars, comment)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [tradeId, reviewerId, trade.seller_id, revieweeDisplayId, stars, comment ?? null]
      );

      res.status(201).json({ data: rows[0] });
    } catch (err: unknown) {
      const pgCode = (err as { code?: string }).code;
      if (pgCode === "23505") {
        res.status(409).json({
          error: "This trade has already been rated",
          code: TradeErrorCode.TRADE_ALREADY_RATED,
        });
        return;
      }
      throw err;
    }
  })
);

export default router;
