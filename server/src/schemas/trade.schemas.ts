import { z } from "zod";
import { MAX_TRADE_STROOPS } from "@airflex/shared/units";

// ---------------------------------------------------------------------------
// Asset-type allowlist
// ---------------------------------------------------------------------------

/**
 * Canonical uppercase values accepted for assetType.
 * Keep this list in sync with ASSET_TYPE_VALUES in
 * frontend/app/lib/assetTypes.ts so validation is consistent on both sides.
 */
export const ASSET_TYPE_VALUES = [
  "MTN_AIRTIME",
  "MTN_DATA",
  "GLO_AIRTIME",
  "GLO_DATA",
  "AIRTEL_AIRTIME",
  "AIRTEL_DATA",
  "9MOBILE_AIRTIME",
  "9MOBILE_DATA",
  "SPECTRANET_DATA",
] as const;

export type AssetTypeValue = (typeof ASSET_TYPE_VALUES)[number];

// ---------------------------------------------------------------------------

/**
 * Schema for POST /api/v1/trades (create listing)
 *
 * Matches the server-side Zod rules AND the frontend sell form validation so
 * both layers share a single source of truth (this file is the canonical one).
 */
export const createTradeSchema = z.object({
  assetType: z.enum(ASSET_TYPE_VALUES, {
    required_error: "assetType is required",
    message:
      "assetType must be one of: " + ASSET_TYPE_VALUES.join(", "),
  }),

  /**
   * Listing amount **in stroops** — the contract's unit, converted by the
   * caller with `toStroops()` from packages/shared (issue #292).
   *
   * Requiring a positive integer removes the ambiguous conversion that used to
   * happen inside services/stellar.ts (`amount * 1_000_000`) and rejects
   * fractional inputs that could drift by a few stroops before reaching the
   * contract. The ceiling mirrors the sell form's ₦1,000,000 listing cap.
   *
   * The route persists the naira equivalent (`fromStroops`) so the
   * naira-denominated platform ledger stays consistent; only this wire format
   * and the escrow call are in stroops.
   */
  amount: z
    .number({ required_error: "amount is required", invalid_type_error: "amount must be a number" })
    .int("amount must be a whole number of stroops")
    .positive("amount must be greater than 0")
    .max(
      Number(MAX_TRADE_STROOPS),
      "amount must not exceed 1,000,000,000,000 stroops (₦1,000,000)"
    ),

  expiresInHours: z
    .number({ required_error: "expiresInHours is required", invalid_type_error: "expiresInHours must be a number" })
    .int("expiresInHours must be a whole number")
    .min(1, "minimum expiry is 1 hour")
    .max(168, "maximum expiry is 7 days (168 hours)"),

  /**
   * Optional contract address the client wants to target. When provided it
   * must match one of the known deployed contract addresses; unknown addresses
   * are rejected with 400. When omitted the route uses ESCROW_CONTRACT_ID.
   */
  contractAddress: z.string().optional(),
});

export type CreateTradeInput = z.infer<typeof createTradeSchema>;

// ---------------------------------------------------------------------------

/**
 * Schema for POST /api/v1/trades/:id/buy
 *
 * The buyer signs the escrow deposit in their own browser and sends only the
 * signed envelope. The secret key is never accepted here — see Issue #342.
 * Use POST /api/v1/trades/:id/buy/prepare to obtain the unsigned XDR first.
 */
export const buyTradeSchema = z.object({
  signedXdr: z
    .string({ required_error: "signedXdr is required" })
    .min(1, "signedXdr must not be empty")
    // Envelopes are base64; a Soroban invoke envelope is comfortably larger
    // than a raw secret key, so this also rejects a key pasted in by mistake.
    .regex(/^[A-Za-z0-9+/=]+$/, "signedXdr must be base64-encoded XDR")
    .min(100, "signedXdr does not look like a transaction envelope"),
});

export type BuyTradeInput = z.infer<typeof buyTradeSchema>;

// ---------------------------------------------------------------------------

/**
 * Schema for GET /api/v1/trades query parameters (pagination + optional filter)
 *
 * This schema is applied to req.query, not req.body.
 * Strings are coerced to integers via transform().
 */
export const paginationSchema = z.object({
  page: z
    .string()
    .optional()
    .transform((v) => (v ? parseInt(v, 10) : 1))
    .pipe(z.number().int().min(1, "page must be at least 1")),

  limit: z
    .string()
    .optional()
    .transform((v) => (v ? parseInt(v, 10) : 20))
    .pipe(
      z
        .number()
        .int()
        .min(1, "limit must be at least 1")
        .max(100, "limit must be 100 or fewer")
    ),

  assetType: z.string().optional(),
  carrier: z.string().optional(),
  minAmount: z
    .string()
    .optional()
    .transform((v) => (v ? parseFloat(v) : undefined))
    .pipe(z.number().min(0).optional()),
  maxAmount: z
    .string()
    .optional()
    .transform((v) => (v ? parseFloat(v) : undefined))
    .pipe(z.number().min(0).optional()),
});

export type PaginationInput = z.infer<typeof paginationSchema>;

// ---------------------------------------------------------------------------
// Dispute reason allowlist
// ---------------------------------------------------------------------------

/**
 * Canonical reason values accepted for POST /api/v1/trades/:id/dispute.
 *
 * These are the only values the server will accept; any other string is
 * rejected with a 422 (validation error) before the request reaches the
 * route handler.  Add new values here and in the OpenAPI spec
 * (`server/openapi.json` → `DisputeBody.properties.reason.enum`) whenever a
 * new dispute category is introduced.
 *
 * Keep this list in sync with the frontend dispute modal's reason dropdown
 * (frontend/app/lib/disputeReasons.ts) so both sides share a single source
 * of truth.
 */
export const DISPUTE_REASON_VALUES = [
  "ITEM_NOT_RECEIVED",
  "ITEM_NOT_AS_DESCRIBED",
  "PAYMENT_NOT_RECEIVED",
  "WRONG_AMOUNT_SENT",
  "DUPLICATE_TRANSACTION",
  "FRAUDULENT_ACTIVITY",
  "OTHER",
] as const;

export type DisputeReasonValue = (typeof DISPUTE_REASON_VALUES)[number];

// ---------------------------------------------------------------------------

/**
 * Schema for POST /api/v1/trades/:id/dispute
 *
 * Previously this validation (required, non-empty, <= 500 chars) lived
 * inline in the route handler instead of as a Zod schema like every other
 * validated endpoint, which meant it wasn't discoverable from src/schemas/
 * and couldn't be reused for OpenAPI documentation the way the other request
 * bodies are.
 *
 * The `reason` field is now validated against the `DISPUTE_REASON_VALUES`
 * enum instead of accepting any free-text string (issue #804).  This prevents
 * garbage values from reaching the database and admin notification payloads,
 * and makes analytics over dispute reasons reliable.
 *
 * The optional `details` field accepts up to 500 characters of free-text
 * elaboration so callers can still explain their specific situation without
 * the main reason being unstructured.
 */
export const disputeSchema = z.object({
  reason: z.enum(DISPUTE_REASON_VALUES, {
    required_error: "Dispute reason is required",
    message:
      "reason must be one of: " + DISPUTE_REASON_VALUES.join(", "),
  }),
  details: z
    .string()
    .trim()
    .max(500, "details cannot exceed 500 characters")
    .optional(),
});

export type DisputeInput = z.infer<typeof disputeSchema>;
