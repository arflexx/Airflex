/**
 * openapi.ts — OpenAPI 3.1 specification for the AirFlex API.
 *
 * The spec is hand-authored from the Zod schemas in src/schemas/ and kept in
 * sync with the route implementations. A CI check (scripts/check-openapi.ts)
 * regenerates and diffs the committed openapi.json to catch drift.
 *
 * Swagger UI is served at GET /api/docs (disabled in production unless
 * ENABLE_API_DOCS=true). The raw JSON document is always available at
 * GET /api/docs.json for tooling consumption.
 */

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "AirFlex API",
    version: "1.0.0",
    description:
      "Open-source P2P Airtime & Data Exchange Marketplace backed by the Stellar Network. " +
      "All protected endpoints require a Bearer JWT obtained from POST /api/v1/auth/verify-otp.",
    contact: {
      name: "AirFlex Core Team",
      url: "https://github.com/arflexx/Airflex",
    },
    license: {
      name: "MIT",
      url: "https://opensource.org/licenses/MIT",
    },
  },
  servers: [
    {
      url: "/",
      description: "Current server",
    },
  ],

  // ---------------------------------------------------------------------------
  // Security schemes
  // ---------------------------------------------------------------------------
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description:
          "JWT issued by POST /api/v1/auth/verify-otp. Pass as `Authorization: Bearer <token>`.",
      },
    },
    schemas: {
      // ------------------------------------------------------------------
      // Generic wrappers
      // ------------------------------------------------------------------
      ErrorResponse: {
        type: "object",
        required: ["error"],
        properties: {
          error: { type: "string", example: "Descriptive error message" },
          code: {
            type: "string",
            description:
              "Machine-readable error code API consumers should branch on instead " +
              "of parsing `error`. Present on every 4xx/5xx response from the " +
              "trades endpoints (issue #618); other endpoints are migrating to it " +
              "incrementally.",
            example: "TRADE_NOT_FOUND",
          },
        },
      },
      ValidationErrorItem: {
        type: "object",
        required: ["field", "message"],
        properties: {
          field: { type: "string", example: "phone" },
          message: { type: "string", example: "phone is required" },
        },
      },
      ValidationErrorResponse: {
        type: "object",
        required: ["errors"],
        properties: {
          errors: {
            type: "array",
            items: { $ref: "#/components/schemas/ValidationErrorItem" },
          },
        },
      },
      PaginationMeta: {
        type: "object",
        required: ["page", "limit", "total", "totalPages"],
        properties: {
          page: { type: "integer", example: 1 },
          limit: { type: "integer", example: 20 },
          total: { type: "integer", example: 100 },
          totalPages: { type: "integer", example: 5 },
        },
      },

      // ------------------------------------------------------------------
      // Auth
      // ------------------------------------------------------------------
      RequestOtpBody: {
        type: "object",
        required: ["phone"],
        properties: {
          phone: {
            type: "string",
            description:
              "E.164 or Nigerian local format (0XXXXXXXXXX). 10–15 digits.",
            example: "+2348012345678",
          },
        },
      },
      VerifyOtpBody: {
        type: "object",
        required: ["phone", "otp"],
        properties: {
          phone: { type: "string", example: "+2348012345678" },
          otp: {
            type: "string",
            minLength: 6,
            maxLength: 6,
            pattern: "^\\d{6}$",
            example: "123456",
          },
        },
      },
      AuthTokenResponse: {
        type: "object",
        required: ["token", "user"],
        properties: {
          token: {
            type: "string",
            description: "Signed JWT — valid for 7 days.",
            example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
          },
          user: {
            type: "object",
            required: ["id", "phone", "stellarPublicKey"],
            properties: {
              id: { type: "string", format: "uuid" },
              phone: { type: "string", example: "+2348012345678" },
              stellarPublicKey: {
                type: "string",
                example: "GABC1234...",
              },
            },
          },
          recoveryCodes: {
            type: "array",
            items: { type: "string", example: "ABC23456789ABCDE" },
            description:
              "8 single-use backup codes. Present ONLY on the very first signup " +
              "(issue #108) — never on later logins.",
          },
        },
      },
      RecoverBody: {
        type: "object",
        required: ["recoveryCode"],
        properties: {
          recoveryCode: {
            type: "string",
            minLength: 16,
            maxLength: 16,
            pattern: "^[A-Za-z0-9]{16}$",
            description: "A single-use backup code issued at signup (issue #108).",
            example: "ABC23456789ABCDE",
          },
        },
      },
      RecoveryTokenResponse: {
        type: "object",
        required: ["token", "message", "expiresIn"],
        properties: {
          token: {
            type: "string",
            description: "One-time JWT (15 min) scoped to recovery — present it to POST /api/v1/auth/recover/change-phone.",
          },
          message: { type: "string" },
          expiresIn: { type: "string", example: "15m" },
        },
      },
      ChangePhoneBody: {
        type: "object",
        required: ["token", "newPhone"],
        properties: {
          token: {
            type: "string",
            description: "The one-time recovery JWT from POST /api/v1/auth/recover.",
          },
          newPhone: {
            type: "string",
            description: "E.164 or Nigerian local format (0XXXXXXXXXX). 10–15 digits.",
            example: "+2348098765432",
          },
        },
      },
      RecoveryStatusResponse: {
        type: "object",
        required: ["data"],
        properties: {
          data: {
            type: "object",
            required: ["remaining"],
            properties: {
              remaining: {
                type: "integer",
                description: "How many backup codes remain unused (issue #108).",
                example: 8,
              },
            },
          },
        },
      },

      // ------------------------------------------------------------------
      // Trade
      // ------------------------------------------------------------------
      TradeStatus: {
        type: "string",
        enum: ["Active", "Locked", "Completed", "Cancelled", "Disputed"],
      },
      TradeOffer: {
        type: "object",
        required: [
          "id",
          "asset_type",
          "amount",
          "status",
          "expires_at",
          "created_at",
          "updated_at",
        ],
        properties: {
          id: { type: "string", format: "uuid" },
          seller_id: {
            type: "string",
            format: "uuid",
            nullable: true,
            description:
              "Seller UUID. Present on detail/create responses but omitted " +
              "from the public listing feed, which exposes `seller_handle` instead (issue #330).",
          },
          seller_handle: {
            type: "string",
            nullable: true,
            example: "@airflex_2f9a",
            description:
              "Opaque, deterministic seller label derived from the user id. " +
              "Included on the public listing feed instead of `seller_id` (issue #330).",
          },
          buyer_id: {
            type: ["string", "null"],
            format: "uuid",
            nullable: true,
          },
          asset_type: { type: "string", example: "MTN_AIRTIME" },
          amount: { type: "number", example: 500 },
          status: { $ref: "#/components/schemas/TradeStatus" },
          contract_listing_id: {
            type: ["string", "null"],
            nullable: true,
            example: "42",
          },
          escrow_tx_hash: {
            type: ["string", "null"],
            nullable: true,
            example: "abc123txhash",
          },
          expires_at: { type: "string", format: "date-time" },
          created_at: { type: "string", format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
        },
      },
      CreateTradeBody: {
        type: "object",
        required: ["assetType", "amount", "expiresInHours"],
        properties: {
          assetType: {
            type: "string",
            maxLength: 50,
            pattern: "^[A-Za-z0-9_-]+$",
            example: "MTN_AIRTIME",
          },
          amount: {
            type: "integer",
            minimum: 1,
            maximum: 1_000_000_000_000,
            example: 500_000_000,
            description:
              "Listing amount **in stroops** (the escrow contract's unit, " +
              "1 NGN = 1,000,000 stroops). The client converts exactly once " +
              "with `toStroops()` from `@airflex/shared`; the server validates " +
              "a positive integer and forwards it to the contract unchanged " +
              "(issue #292).",
          },
          expiresInHours: {
            type: "integer",
            minimum: 1,
            maximum: 168,
            example: 24,
          },
        },
      },
      BuyTradeBody: {
        type: "object",
        required: ["signedXdr"],
        properties: {
          signedXdr: {
            type: "string",
            description:
              "The escrow deposit envelope returned by " +
              "`POST /api/v1/trades/{id}/buy/prepare`, signed by the buyer in " +
              "their own browser. Base64 XDR. The buyer's secret key is never " +
              "sent to this API.",
            example: "AAAAAgAAAAD...",
          },
        },
      },
      DisputeBody: {
        type: "object",
        required: ["reason"],
        properties: {
          reason: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "Why the trade is being disputed.",
            example: "Seller did not deliver the airtime after payment was locked.",
          },
        },
      },
      PrepareBuyResponse: {
        type: "object",
        required: ["xdr", "networkPassphrase", "publicKey"],
        properties: {
          xdr: {
            type: "string",
            description: "Unsigned, already-simulated transaction envelope (base64 XDR).",
          },
          networkPassphrase: {
            type: "string",
            description: "Network the envelope must be signed against.",
            example: "Test SDF Network ; September 2015",
          },
          publicKey: {
            type: "string",
            description: "Buyer's Stellar account — the envelope's source account.",
          },
        },
      },
      TradeListResponse: {
        type: "object",
        required: ["data", "pagination"],
        properties: {
          data: {
            type: "array",
            items: { $ref: "#/components/schemas/TradeOffer" },
          },
          pagination: { $ref: "#/components/schemas/PaginationMeta" },
        },
      },

      // ------------------------------------------------------------------
      // Wallet
      // ------------------------------------------------------------------
      WalletResponse: {
        type: "object",
        required: ["publicKey", "balance", "asset", "network"],
        properties: {
          publicKey: { type: "string", example: "GABC1234..." },
          balance: {
            type: "string",
            description: "XLM balance as a decimal string.",
            example: "10000.0000000",
          },
          asset: { type: "string", example: "XLM" },
          network: { type: "string", example: "testnet" },
        },
      },
      Bank: {
        type: "object",
        required: ["code", "name"],
        properties: {
          code: { type: "string", example: "058" },
          name: { type: "string", example: "Guaranty Trust Bank" },
        },
      },
      BanksResponse: {
        type: "object",
        required: ["banks"],
        properties: {
          banks: {
            type: "array",
            items: { $ref: "#/components/schemas/Bank" },
          },
        },
      },
      ResolveAccountResponse: {
        type: "object",
        required: ["account_name"],
        properties: {
          account_name: { type: "string", example: "JOHN DOE" },
        },
      },
      WithdrawBody: {
        type: "object",
        required: ["amount", "bank_code", "account_number", "account_name"],
        properties: {
          amount: { type: "number", exclusiveMinimum: 0, example: 1000 },
          bank_code: { type: "string", example: "058" },
          account_number: { type: "string", example: "0123456789" },
          account_name: { type: "string", example: "JOHN DOE" },
        },
      },

      // ------------------------------------------------------------------
      // Profile
      // ------------------------------------------------------------------
      ProfileResponse: {
        type: "object",
        required: ["data"],
        properties: {
          data: {
            type: "object",
            required: [
              "id",
              "maskedPhone",
              "createdAt",
              "totalTradesCompleted",
              "stellarPublicKey",
            ],
            properties: {
              id: { type: "string", format: "uuid" },
              maskedPhone: {
                type: "string",
                example: "+234 *** *** 5678",
              },
              createdAt: { type: "string", format: "date-time" },
              totalTradesCompleted: { type: "integer", example: 5 },
              stellarPublicKey: { type: "string", example: "GABC1234..." },
              kycStatus: {
                type: "string",
                enum: ["unverified", "pending", "verified", "rejected"],
                example: "verified",
              },
              referralCode: {
                type: "string",
                example: "K7QM2XWTHN4PZR8C",
              },
              display_handle: {
                type: ["string", "null"],
                nullable: true,
                description:
                  "User-chosen display handle (issue #829). Null when the user has not set one.",
                example: "@airflex_trader",
              },
            },
          },
        },
      },
      ReferralStatsResponse: {
        type: "object",
        required: ["referralCode", "totalReferrals", "verifiedReferrals", "totalRewardsCredited"],
        properties: {
          referralCode: { type: "string", example: "AIR77REF" },
          totalReferrals: { type: "integer", example: 10 },
          verifiedReferrals: { type: "integer", example: 7 },
          totalRewardsCredited: { type: "number", example: 350 },
        },
      },
      ProfileTradesResponse: {
        type: "object",
        required: ["data", "pagination"],
        properties: {
          data: {
            type: "array",
            items: { $ref: "#/components/schemas/TradeOffer" },
          },
          pagination: { $ref: "#/components/schemas/PaginationMeta" },
        },
      },
      DeleteAccountResponse: {
        type: "object",
        required: ["message", "scheduledDeletionAt"],
        properties: {
          message: {
            type: "string",
            example:
              "Account deletion requested. Your account will be anonymised in 30 days.",
          },
          scheduledDeletionAt: {
            type: "string",
            format: "date-time",
            description: "ISO timestamp 30 days from now.",
          },
        },
      },
      DeletionStatusResponse: {
        type: "object",
        required: ["pendingDeletion"],
        properties: {
          pendingDeletion: { type: "boolean" },
          scheduledDeletionAt: {
            type: ["string", "null"],
            format: "date-time",
            nullable: true,
          },
        },
      },

      // ------------------------------------------------------------------
      // Admin
      // ------------------------------------------------------------------
      QueueStats: {
        type: "object",
        required: ["name", "waiting", "active", "completed", "failed", "delayed"],
        properties: {
          name: { type: "string", example: "fund-stellar-account" },
          waiting: { type: "integer", example: 0 },
          active: { type: "integer", example: 1 },
          completed: { type: "integer", example: 42 },
          failed: { type: "integer", example: 2 },
          delayed: { type: "integer", example: 0 },
          recentFailures: {
            type: "array",
            items: {
              type: "object",
              properties: {
                jobId: { type: "string" },
                data: { type: "object" },
                failedReason: { type: "string" },
                timestamp: { type: "string", format: "date-time" },
              },
            },
          },
        },
      },
      QueuesResponse: {
        type: "object",
        required: ["queues"],
        properties: {
          queues: {
            type: "array",
            items: { $ref: "#/components/schemas/QueueStats" },
          },
        },
      },
      AnalyticsOverview: {
        type: "object",
        required: ["data"],
        properties: {
          data: {
            type: "object",
            required: [
              "totalUsers",
              "totalTrades",
              "tradeVolume",
              "feeRevenue",
              "successRate",
            ],
            properties: {
              totalUsers: { type: "integer", example: 1240 },
              totalTrades: { type: "integer", example: 860 },
              tradeVolume: { type: "number", example: 482500 },
              feeRevenue: { type: "number", example: 9650 },
              successRate: { type: "number", example: 87.5 },
            },
          },
        },
      },
      AnalyticsTimeseriesPoint: {
        type: "object",
        required: ["date", "tradeCount", "volume"],
        properties: {
          date: { type: "string", format: "date", example: "2026-08-01" },
          tradeCount: { type: "integer", example: 42 },
          volume: { type: "number", example: 21000 },
        },
      },
      AnalyticsTimeseriesResponse: {
        type: "object",
        required: ["data"],
        properties: {
          data: {
            type: "array",
            items: { $ref: "#/components/schemas/AnalyticsTimeseriesPoint" },
          },
        },
      },
      AnalyticsAssetsResponse: {
        type: "object",
        required: ["data"],
        properties: {
          data: {
            type: "array",
            items: {
              type: "object",
              required: ["assetType", "tradeCount", "volume"],
              properties: {
                assetType: { type: "string", example: "MTN_AIRTIME" },
                tradeCount: { type: "integer", example: 310 },
                volume: { type: "number", example: 155000 },
              },
            },
          },
        },
      },
      DataExport: {
        type: "object",
        required: ["id", "status", "format", "requestedAt", "statusUrl"],
        properties: {
          id: { type: "string", format: "uuid" },
          status: {
            type: "string",
            enum: ["pending", "processing", "ready", "failed", "expired"],
          },
          format: { type: "string", enum: ["json"] },
          requestedAt: { type: "string", format: "date-time" },
          completedAt: { type: ["string", "null"], format: "date-time" },
          expiresAt: { type: ["string", "null"], format: "date-time" },
          statusUrl: { type: "string", format: "uri" },
          download: {
            type: ["object", "null"],
            description:
              "Present once status is ready. The signed URL is short-lived " +
              "(DATA_EXPORT_LINK_TTL_SECONDS); request statusUrl again for a fresh one.",
            required: ["url", "expiresAt"],
            properties: {
              url: { type: "string", format: "uri" },
              expiresAt: { type: "string", format: "date-time" },
            },
          },
        },
      },
      AuditLogEntry: {
        type: "object",
        required: ["id", "occurred_at", "actor_id", "action", "target_type", "target_id", "metadata"],
        properties: {
          id: { type: "string", format: "uuid" },
          occurred_at: { type: "string", format: "date-time" },
          actor_id: { type: "string", format: "uuid" },
          actor_role: { type: ["string", "null"], example: "admin" },
          action: {
            type: "string",
            enum: [
              "trade.dispute_resolved",
              "fraud_flag.reviewed",
              "webhook.replayed",
              "user.banned",
              "user.unbanned",
              "kyc.approved",
              "kyc.rejected",
            ],
          },
          target_type: {
            type: "string",
            enum: ["trade", "fraud_flag", "webhook_event", "user", "kyc"],
          },
          target_id: { type: "string" },
          before_value: { description: "Resource state before the action (any JSON value or null)." },
          after_value: { description: "Resource state after the action (any JSON value or null)." },
          metadata: {
            type: "object",
            description: "Request context: requestId, ip, userAgent.",
          },
        },
      },
    },

    // ------------------------------------------------------------------
    // Reusable responses
    // ------------------------------------------------------------------
    responses: {
      Unauthorized: {
        description: "Missing or invalid Bearer JWT.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
            example: { error: "Missing or invalid Authorization header" },
          },
        },
      },
      Forbidden: {
        description: "Authenticated but not permitted to perform this action.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
            example: { error: "Only the seller can confirm delivery" },
          },
        },
      },
      NotFound: {
        description: "The requested resource does not exist.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
            example: { error: "Trade offer not found" },
          },
        },
      },
      UnprocessableEntity: {
        description: "Request body failed schema validation.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ValidationErrorResponse" },
            example: { errors: [{ field: "phone", message: "phone is required" }] },
          },
        },
      },
      TooManyRequests: {
        description: "Rate limit exceeded.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
            example: { error: "Too many requests. Please slow down." },
          },
        },
      },
      InternalError: {
        description: "Unexpected server error.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorResponse" },
            example: { error: "Internal server error" },
          },
        },
      },
    },
  },

  // Global security — overridden per-endpoint where auth is not required
  security: [{ bearerAuth: [] }],

  // ---------------------------------------------------------------------------
  // Paths
  // ---------------------------------------------------------------------------
  paths: {
    // ------------------------------------------------------------------ Health
    "/health": {
      get: {
        tags: ["Health"],
        summary: "Health probe",
        description:
          "Checks the database (SELECT 1) and Redis (PING). Returns 200 when every configured dependency is reachable, 503 otherwise. Redis reports `disabled` when REDIS_URL is unset.",
        security: [],
        responses: {
          "200": {
            description: "Server is alive.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", enum: ["ok", "error"] },
                    db: { type: "string", enum: ["ok", "error"] },
                    redis: { type: "string", enum: ["ok", "error", "disabled"] },
                    uptime: { type: "integer", description: "Process uptime in seconds." },
                    version: { type: "string", example: "1.0.0" },
                    timestamp: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
          "503": { description: "The database or Redis is unreachable; the failing component is `error`." },
        },
      },
    },
    "/ready": {
      get: {
        tags: ["Health"],
        summary: "Readiness probe",
        description: "Returns 200 when the server and database are ready to serve traffic.",
        security: [],
        responses: {
          "200": {
            description: "Server and DB are ready.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "ready" },
                    db: { type: "string", example: "ok" },
                  },
                },
              },
            },
          },
          "503": {
            description: "Database not reachable.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "not ready" },
                    db: { type: "string", example: "error" },
                  },
                },
              },
            },
          },
        },
      },
    },

    // ------------------------------------------------------------------ Auth
    "/api/v1/auth/request-otp": {
      post: {
        tags: ["Auth"],
        summary: "Request OTP",
        description:
          "Sends a 6-digit OTP to the provided phone number via Termii SMS. " +
          "Creates a new user record on first call (upsert).",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RequestOtpBody" },
            },
          },
        },
        responses: {
          "200": {
            description: "OTP sent successfully.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string", example: "OTP sent successfully" },
                  },
                },
              },
            },
          },
          "422": { $ref: "#/components/responses/UnprocessableEntity" },
          "429": { $ref: "#/components/responses/TooManyRequests" },
          "500": { $ref: "#/components/responses/InternalError" },
          "502": {
            description: "Termii SMS service unavailable.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { error: "Failed to send OTP. Please try again." },
              },
            },
          },
        },
      },
    },
    "/api/v1/auth/verify-otp": {
      post: {
        tags: ["Auth"],
        summary: "Verify OTP and obtain JWT",
        description:
          "Verifies the OTP against Termii. On success issues a 7-day JWT and " +
          "provisions a Stellar wallet for new users.",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/VerifyOtpBody" },
            },
          },
        },
        responses: {
          "200": {
            description: "OTP verified — JWT issued.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AuthTokenResponse" },
              },
            },
          },
          "400": {
            description: "Invalid or expired OTP.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "422": { $ref: "#/components/responses/UnprocessableEntity" },
          "500": { $ref: "#/components/responses/InternalError" },
          "502": {
            description: "Termii verification service unavailable.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/api/v1/auth/recover": {
      post: {
        tags: ["Auth"],
        summary: "Recover account with a backup code",
        description:
          "Redeems a single-use backup code (issue #108) and returns a short-lived " +
          "one-time token that can be used to register a new phone number. " +
          "5 failed attempts from the same IP within 1 hour trigger a 429 lockout.",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/RecoverBody" },
            },
          },
        },
        responses: {
          "200": {
            description: "Code accepted — one-time recovery token issued.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/RecoveryTokenResponse" },
              },
            },
          },
          "401": {
            description: "Invalid or already-used recovery code.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "422": { $ref: "#/components/responses/UnprocessableEntity" },
          "429": { $ref: "#/components/responses/TooManyRequests" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/auth/recover/change-phone": {
      post: {
        tags: ["Auth"],
        summary: "Register a new phone number after recovery",
        description:
          "Presents the one-time recovery token from POST /api/v1/auth/recover " +
          "and moves the account to a new phone number. Sends an OTP to the new phone " +
          "number and prompts the user to verify ownership via POST /api/v1/auth/verify-otp " +
          "before a session JWT is issued.",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ChangePhoneBody" },
            },
          },
        },
        responses: {
          "200": {
            description: "Phone number updated — verification prompt returned.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    phone: { type: "string" },
                    requiresVerification: { type: "boolean" },
                  },
                },
              },
            },
          },
          "401": {
            description: "Recovery token is invalid, expired, or not recovery-scoped.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": {
            description: "The new phone number is already registered to another account.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "422": { $ref: "#/components/responses/UnprocessableEntity" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/auth/recovery-codes/status": {
      get: {
        tags: ["Auth"],
        summary: "Check remaining recovery codes",
        description:
          "Returns how many backup codes remain unused for the authenticated user " +
          "(issue #108). The codes themselves are never revealed.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Remaining code count.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/RecoveryStatusResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ------------------------------------------------------------------ Trades
    "/api/v1/trades": {
      get: {
        tags: ["Trades"],
        summary: "List active trade offers",
        description: "Returns paginated active listings that have not expired.",
        security: [],
        parameters: [
          {
            name: "page",
            in: "query",
            schema: { type: "integer", minimum: 1, default: 1 },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          },
        ],
        responses: {
          "200": {
            description: "Paginated list of active trade offers.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/TradeListResponse" },
              },
            },
          },
          "400": {
            description: "Invalid query parameters.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { error: "Invalid query parameters", code: "INVALID_QUERY" },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      post: {
        tags: ["Trades"],
        summary: "Create a trade offer",
        description:
          "Creates a new trade listing. Calls `create_listing` on the Soroban escrow contract " +
          "and stores the resulting on-chain listing ID. Rate-limited to `MAX_TRADES_PER_HOUR` " +
          "(default 10) requests per user per hour (issue #617 / #614).",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: false,
            description: "Optional idempotency key to prevent duplicate listing creation on retry.",
            schema: { type: "string" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateTradeBody" },
            },
          },
        },
        responses: {
          "201": {
            description: "Trade offer created.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    data: { $ref: "#/components/schemas/TradeOffer" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Seller wallet not found or contract call failed.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { error: "Seller wallet not found", code: "WALLET_NOT_FOUND" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": {
            description: "Seller has not completed KYC verification.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: {
                  error:
                    "KYC verification is required before creating a trade listing. " +
                    "Submit your KYC documents via POST /api/kyc/submit.",
                  code: "KYC_REQUIRED",
                },
              },
            },
          },
          "404": {
            description: "Authenticated user row could not be found.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { error: "User not found", code: "USER_NOT_FOUND" },
              },
            },
          },
          "422": { $ref: "#/components/responses/UnprocessableEntity" },
          "429": {
            description:
              "Caller exceeded MAX_TRADES_PER_HOUR trade-creation requests (issue #617 / #614).",
            headers: {
              "Retry-After": {
                description: "Seconds until the rate-limit window resets.",
                schema: { type: "integer" },
              },
            },
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: {
                  error: "Too many trade creation requests. Try again in 1 minute(s).",
                  code: "TRADE_RATE_LIMITED",
                },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/trades/{id}": {
      get: {
        tags: ["Trades"],
        summary: "Get trade by ID",
        security: [],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description: "Trade offer found.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    data: { $ref: "#/components/schemas/TradeOffer" },
                  },
                },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/trades/{id}/buy/prepare": {
      post: {
        tags: ["Trades"],
        summary: "Build the unsigned escrow deposit for a buy",
        description:
          "Returns the simulated but unsigned `deposit_to_escrow` envelope for the " +
          "authenticated buyer to sign locally. Takes no request body. " +
          "Sign the returned XDR client-side, then POST it to " +
          "`/api/v1/trades/{id}/buy`.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description: "Unsigned envelope ready for client-side signing.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    data: { $ref: "#/components/schemas/PrepareBuyResponse" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Trade not available, already locked, or buyer is the seller.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: {
                  error: "Trade is not available for purchase (status: Locked)",
                  code: "TRADE_NOT_AVAILABLE",
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/trades/{id}/buy": {
      post: {
        tags: ["Trades"],
        summary: "Submit a signed escrow deposit for a trade",
        description:
          "Submits the buyer-signed `deposit_to_escrow` envelope from " +
          "`/buy/prepare` to the network. Trade status transitions to Locked.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/BuyTradeBody" },
            },
          },
        },
        responses: {
          "200": {
            description: "Escrow deposit confirmed — trade is now Locked.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    data: { $ref: "#/components/schemas/TradeOffer" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Trade not available, already locked, or buyer is the seller.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: {
                  error: "Seller cannot buy their own trade",
                  code: "TRADE_SELF_BUY_FORBIDDEN",
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "422": { $ref: "#/components/responses/UnprocessableEntity" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/trades/{id}/cancel": {
      post: {
        tags: ["Trades"],
        summary: "Seller cancels a trade (issue #820)",
        description:
          "Cancels an Active or Locked trade. Only the seller may call this. If the trade is Locked, the buyer receives a `trade_seller_cancelled` notification and an on-chain refund is enqueued.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description: "Trade cancelled.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string", example: "Trade cancelled." },
                    data: { $ref: "#/components/schemas/TradeOffer" },
                  },
                },
              },
            },
          },
          "400": { $ref: "#/components/responses/UnprocessableEntity" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": {
            description: "Trade status changed concurrently.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/trades/{id}/confirm-delivery": {
      post: {
        tags: ["Trades"],
        summary: "Confirm delivery (seller only)",
        description:
          "Signals that the seller has delivered the airtime/data. Returns 202 immediately. " +
          "Payment release runs asynchronously via the Soroban `release_payment` call " +
          "with up to 3 retry attempts. Parties are notified via SSE.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "202": {
            description: "Delivery confirmation accepted — payment release in progress.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    tradeId: { type: "string", format: "uuid" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Trade not in Locked state.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: {
                  error: "Trade cannot be confirmed in its current state (Active). Only Locked trades can be confirmed.",
                  code: "TRADE_INVALID_STATE",
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/trades/{id}/dispute": {
      post: {
        tags: ["Trades"],
        summary: "Dispute a locked trade",
        description:
          "Escalates a Locked trade to Disputed. Either the buyer or the seller " +
          "of the trade may call this. An admin resolves the dispute via " +
          "POST /api/v1/admin/trades/{id}/resolve.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/DisputeBody" },
            },
          },
        },
        responses: {
          "200": {
            description: "Trade successfully disputed.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: { type: "string" },
                    data: { $ref: "#/components/schemas/TradeOffer" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Trade is not in a state that can be disputed.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: {
                  error: "Only locked trades can be disputed (current status: Active)",
                  code: "TRADE_NOT_LOCKED",
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": {
            description: "Caller is neither the buyer nor the seller of this trade.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: {
                  error: "Only the buyer or seller can dispute this trade",
                  code: "TRADE_FORBIDDEN_DISPUTE",
                },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": {
            description: "Trade is already disputed or is no longer Locked.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
                example: { error: "Trade is already disputed", code: "TRADE_ALREADY_DISPUTED" },
              },
            },
          },
          "422": { $ref: "#/components/responses/UnprocessableEntity" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ------------------------------------------------------------------ Wallet
    "/api/v1/wallet": {
      get: {
        tags: ["Wallet"],
        summary: "Get wallet balance",
        description:
          "Returns the authenticated user's Stellar public key and current XLM balance " +
          "fetched from Horizon. The secret key is never returned.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Wallet details.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/WalletResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
          "502": {
            description: "Horizon RPC unavailable.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/api/v1/wallet/banks": {
      get: {
        tags: ["Wallet"],
        summary: "List Nigerian banks",
        description: "Returns Paystack's list of Nigerian banks for account number resolution.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Bank list.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/BanksResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "500": { $ref: "#/components/responses/InternalError" },
          "502": {
            description: "Paystack API unavailable.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/api/v1/wallet/resolve-account": {
      get: {
        tags: ["Wallet"],
        summary: "Resolve bank account name",
        description: "Resolves a Nigerian bank account number to the account holder name via Paystack.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "account_number",
            in: "query",
            required: true,
            schema: { type: "string", example: "0123456789" },
          },
          {
            name: "bank_code",
            in: "query",
            required: true,
            schema: { type: "string", example: "058" },
          },
        ],
        responses: {
          "200": {
            description: "Account name resolved.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ResolveAccountResponse" },
              },
            },
          },
          "400": {
            description: "Missing or invalid query parameters.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "500": { $ref: "#/components/responses/InternalError" },
          "502": {
            description: "Paystack API unavailable.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/api/v1/wallet/withdraw": {
      post: {
        tags: ["Wallet"],
        summary: "Withdraw to bank account",
        description: "Initiates a withdrawal to a Nigerian bank account via Paystack.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            description:
              "Unique key per withdrawal (8–128 characters: letters, digits, '.', '_', ':', '-'). " +
              "A retry with the same key and body returns the original response without debiting again.",
            schema: { type: "string", minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9._:-]+$" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/WithdrawBody" },
            },
          },
        },
        responses: {
          "200": {
            description: "Withdrawal initiated successfully.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { success: { type: "boolean", example: true } },
                },
              },
            },
          },
          "400": {
            description: "Invalid input, missing or malformed Idempotency-Key, or insufficient balance.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "422": {
            description: "The Idempotency-Key was already used with a different request body.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ------------------------------------------------------------------ Profile
    "/api/v1/profile": {
      get: {
        tags: ["Profile"],
        summary: "Get own profile",
        description:
          "Returns the authenticated user's profile metadata. Phone is masked.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Profile data.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ProfileResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
      delete: {
        tags: ["Profile"],
        summary: "Request account deletion (GDPR/NDPR)",
        description:
          "Initiates a 30-day soft-delete grace period. The account is marked " +
          "`pending_deletion`. After 30 days all PII is anonymised. " +
          "All pending trades are cancelled and escrow refunds are triggered. " +
          "A confirmation SMS is sent via Termii.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Deletion request accepted.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/DeleteAccountResponse" },
              },
            },
          },
          "400": {
            description: "Account deletion already pending.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/profile/trades": {
      get: {
        tags: ["Profile"],
        summary: "Get own trade history",
        description:
          "Returns paginated trade history for the authenticated user " +
          "(as seller or buyer). Filterable by status.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "page",
            in: "query",
            schema: { type: "integer", minimum: 1, default: 1 },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 50, default: 10 },
          },
          {
            name: "status",
            in: "query",
            schema: {
              type: "string",
              enum: ["All", "Active", "Locked", "Completed", "Cancelled", "Disputed"],
              default: "All",
            },
          },
        ],
        responses: {
          "200": {
            description: "Paginated trade history.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ProfileTradesResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/profile/deletion-status": {
      get: {
        tags: ["Profile"],
        summary: "Check account deletion status",
        description: "Returns whether the account has a pending deletion request and when it is scheduled.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Deletion status.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/DeletionStatusResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/profile/cancel-deletion": {
      post: {
        tags: ["Profile"],
        summary: "Cancel pending account deletion",
        description: "Cancels a pending 30-day deletion request within the grace window.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Deletion request cancelled successfully.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    message: {
                      type: "string",
                      example: "Account deletion cancelled. Your account is restored.",
                    },
                  },
                },
              },
            },
          },
          "400": {
            description: "No pending deletion request to cancel.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },

    // ------------------------------------------------------------------ Events
    //
    // eventsRouter is mounted at both /api/v1/events (current) and /api/events
    // (legacy alias — see routes/index.ts). Both paths are documented here so
    // the versioned endpoint clients are told to use isn't missing from the
    // spec (issue: the SSE endpoint was undocumented under its /api/v1 path).
    "/api/v1/events": {
      get: {
        tags: ["Events"],
        summary: "Server-Sent Events stream",
        description:
          "Persistent SSE connection for real-time trade status updates. " +
          "Event types: `connected`, `trade_completed`, `trade_disputed`, `admin_alert`. " +
          "Also available, unversioned, at `/api/events` for backwards compatibility.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "SSE stream opened.",
            content: {
              "text/event-stream": {
                schema: { type: "string" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/api/events": {
      get: {
        tags: ["Events"],
        summary: "Server-Sent Events stream (legacy alias)",
        description:
          "Unversioned alias for `/api/v1/events`, kept for backwards " +
          "compatibility. Prefer `/api/v1/events` for new integrations.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "SSE stream opened.",
            content: {
              "text/event-stream": {
                schema: { type: "string" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },

    // ------------------------------------------------------------------ Admin
    "/api/v1/admin/queues": {
      get: {
        tags: ["Admin"],
        summary: "Job queue metrics",
        description:
          "Returns queue depths and recent failure counts for all BullMQ job queues. " +
          "Admin access required.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Queue stats for all job types.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/QueuesResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/admin/analytics/overview": {
      get: {
        tags: ["Admin"],
        summary: "Platform analytics overview",
        description:
          "Platform-level metrics for the admin dashboard (issue #110): total users, " +
          "total trades, completed trade volume, platform fee revenue, and success " +
          "rate. Cached in Redis for 5 minutes.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Platform metrics.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AnalyticsOverview" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/admin/analytics/trades/timeseries": {
      get: {
        tags: ["Admin"],
        summary: "Daily trade volume timeseries",
        description:
          "Daily trade counts and volume for the range [?from, ?to] (issue #110). " +
          "Both params are ISO-8601 dates; they default to the last 30 days. " +
          "Cached in Redis for 5 minutes.",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "from",
            in: "query",
            schema: {
              type: "string",
              format: "date",
              example: "2026-08-01",
            },
          },
          {
            name: "to",
            in: "query",
            schema: {
              type: "string",
              format: "date",
              example: "2026-08-28",
            },
          },
        ],
        responses: {
          "200": {
            description: "Daily trade counts and volume.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AnalyticsTimeseriesResponse" },
              },
            },
          },
          "400": {
            description: "Invalid query parameters.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/admin/analytics/assets": {
      get: {
        tags: ["Admin"],
        summary: "Per-asset-type trade breakdown",
        description:
          "Trade counts and volume grouped by asset_type (issue #110), ordered by " +
          "volume. Cached in Redis for 5 minutes.",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Per-asset breakdown.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AnalyticsAssetsResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/admin/audit-logs": {
      get: {
        tags: ["Admin"],
        summary: "Query the immutable admin audit trail (super_admin only)",
        description:
          "State-changing admin actions (dispute resolutions, fraud flag reviews, webhook " +
          "replays, ...) with actor, target, before/after state and request context, newest " +
          "first (issue #539). Entries are append-only: POST/PUT/PATCH/DELETE return 405 and " +
          "the database rejects modification. Entries older than 365 days are purged daily.",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "actorId", in: "query", schema: { type: "string", format: "uuid" } },
          {
            name: "action",
            in: "query",
            schema: { $ref: "#/components/schemas/AuditLogEntry/properties/action" },
          },
          {
            name: "targetType",
            in: "query",
            schema: { $ref: "#/components/schemas/AuditLogEntry/properties/target_type" },
          },
          { name: "targetId", in: "query", schema: { type: "string", maxLength: 128 } },
          { name: "from", in: "query", schema: { type: "string", format: "date-time" } },
          { name: "to", in: "query", schema: { type: "string", format: "date-time" } },
          {
            name: "page",
            in: "query",
            schema: { type: "integer", minimum: 1, default: 1 },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          },
        ],
        responses: {
          "200": {
            description: "Matching audit entries.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["data", "pagination"],
                  properties: {
                    data: {
                      type: "array",
                      items: { $ref: "#/components/schemas/AuditLogEntry" },
                    },
                    pagination: { $ref: "#/components/schemas/PaginationMeta" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Invalid query parameters.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/users/me/export": {
      get: {
        tags: ["Profile"],
        summary: "Request a GDPR data portability export",
        description:
          "Starts asynchronous generation of a machine-readable JSON export of all personal " +
          "data held about the caller: account details, KYC record, trade history, ratings, " +
          "wallet ledger, withdrawals and referrals (issue #539). Credentials and raw payment " +
          "details are omitted or masked; the export lists every redaction. The user is " +
          "notified by SMS when it is ready. Limited to one request per user per 24 hours.",
        security: [{ bearerAuth: [] }],
        responses: {
          "202": {
            description: "Export accepted for generation.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["message", "export"],
                  properties: {
                    message: { type: "string" },
                    export: { $ref: "#/components/schemas/DataExport" },
                  },
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "429": {
            description:
              "An export was already requested in the last 24 hours. The Retry-After header " +
              "gives the seconds until a new request is allowed; `export` is the existing request.",
            headers: {
              "Retry-After": { schema: { type: "integer" } },
            },
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["error", "retryAfterSeconds", "export"],
                  properties: {
                    error: { type: "string" },
                    retryAfterSeconds: { type: "integer" },
                    export: { $ref: "#/components/schemas/DataExport" },
                  },
                },
              },
            },
          },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/users/me/export/{exportId}": {
      get: {
        tags: ["Profile"],
        summary: "Get the status of a data export",
        description:
          "Returns the caller's export request. Once ready, `download.url` is a signed URL " +
          "valid for a short time (default 15 minutes).",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "exportId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description: "Export status.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["export"],
                  properties: {
                    export: { $ref: "#/components/schemas/DataExport" },
                  },
                },
              },
            },
          },
          "400": {
            description: "Malformed export id.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/v1/users/me/export/{exportId}/download": {
      get: {
        tags: ["Profile"],
        summary: "Download a data export via signed URL",
        description:
          "Returns the export as a JSON attachment. Authorised by the HMAC signature in the " +
          "query string (bound to the export, its owner and the expiry), so no Bearer token " +
          "is needed. Invalid, expired or unknown links all return 404.",
        security: [],
        parameters: [
          {
            name: "exportId",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "expires",
            in: "query",
            required: true,
            description: "Link expiry, Unix epoch seconds.",
            schema: { type: "integer" },
          },
          {
            name: "signature",
            in: "query",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": {
            description: "The export document.",
            content: {
              "application/json": {
                schema: { type: "object" },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/referrals": {
      get: {
        tags: ["Referrals"],
        summary: "Get own referral stats",
        description: "Returns the authenticated user's referral code, total referral counts, and total rewards credited (issue #818).",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Referral statistics.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ReferralStatsResponse" },
                example: {
                  referralCode: "AIR77REF",
                  totalReferrals: 10,
                  verifiedReferrals: 7,
                  totalRewardsCredited: 350,
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
    "/api/v1/referrals/stats": {
      get: {
        tags: ["Referrals"],
        summary: "Get own referral stats (alias)",
        description: "Alias for GET /api/v1/referrals. Kept for backwards compatibility (issue #818).",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Referral statistics.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ReferralStatsResponse" },
                example: {
                  referralCode: "AIR77REF",
                  totalReferrals: 10,
                  verifiedReferrals: 7,
                  totalRewardsCredited: 350,
                },
              },
            },
          },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "500": { $ref: "#/components/responses/InternalError" },
        },
      },
    },
  },

  tags: [
    { name: "Health", description: "Liveness and readiness probes" },
    { name: "Auth", description: "OTP-based phone authentication" },
    { name: "Trades", description: "P2P trade offer marketplace" },
    { name: "Wallet", description: "Stellar wallet and Paystack withdrawals" },
    { name: "Referrals", description: "Referral programme statistics and rewards" },
    { name: "Profile", description: "User profile and account management" },
    { name: "Events", description: "Real-time Server-Sent Events stream" },
    { name: "Admin", description: "Platform administration and monitoring" },
  ],
} as const;

// Keep every registered Express method/path represented in the generated
// document. These coverage entries provide stable operation placeholders for
// legacy aliases and handlers that do not yet have route-specific schemas.
// The route-coverage check fails when a new handler is added without updating
// this map (or the detailed operations above).
const routeCoverageOperations: Record<string, string[]> = {
  "/api/admin/analytics/assets": ["get"],
  "/api/admin/analytics/overview": ["get"],
  "/api/admin/analytics/trades/timeseries": ["get"],
  "/api/admin/audit-logs": ["get"],
  "/api/admin/flagged-accounts": ["get"],
  "/api/admin/fraud-flags": ["get"],
  "/api/admin/metrics": ["get"],
  "/api/admin/queues": ["get"],
  "/api/admin/trades": ["get"],
  "/api/admin/users": ["get"],
  "/api/admin/users/{phone}": ["get"],
  "/api/admin/webhooks": ["get"],
  "/api/docs": ["get"],
  "/api/docs.json": ["get"],
  "/api/rates": ["get"],
  "/api/test-async-error": ["get"],
  "/api/trades": ["get", "post"],
  "/api/trades/{id}": ["get"],
  "/api/trades/{id}/buy": ["post"],
  "/api/trades/{id}/buy/prepare": ["post"],
  "/api/trades/{id}/confirm-delivery": ["post"],
  "/api/trades/{id}/dispute": ["post"],
  "/api/trades/{id}/rate": ["post"],
  "/api/users/me/export": ["get"],
  "/api/users/me/export/{exportId}": ["get"],
  "/api/users/me/export/{exportId}/download": ["get"],
  "/api/users/{id}/ratings": ["get"],
  "/api/v1/admin/flagged-accounts": ["get"],
  "/api/v1/admin/fraud-flags": ["get"],
  "/api/v1/admin/fraud-flags/{id}": ["patch"],
  "/api/v1/admin/metrics": ["get"],
  "/api/v1/admin/trades": ["get"],
  "/api/v1/admin/trades/{id}/resolve": ["post"],
  "/api/v1/admin/users": ["get"],
  "/api/v1/admin/users/{phone}": ["get"],
  "/api/v1/admin/users/{id}/kyc": ["patch"],
  "/api/v1/admin/webhooks": ["get"],
  "/api/v1/admin/webhooks/{id}/replay": ["post"],
  "/api/v1/auth/revoke": ["post"],
  "/api/v1/events": ["get"],
  "/api/v1/profile": ["patch", "put"],
  "/api/v1/rates": ["get"],
  "/api/v1/referrals": ["get"],
  "/api/v1/referrals/stats": ["get"],
  "/api/v1/profile/phone/confirm": ["post"],
  "/api/v1/profile/phone/request": ["post"],
  "/api/v1/test-async-error": ["get"],
  "/api/v1/trades/{id}/dispute": ["post"],
  "/api/v1/trades/{id}/rate": ["post"],
  "/api/v1/users/{id}/ratings": ["get"],
  "/api/v1/wallet/unlock": ["post"],
  "/api/v1/wallet/deposit": ["post"],
  "/api/v1/webhooks/paystack": ["post"],
  "/api/v1/webhooks/stellar": ["post"],
  "/api/kyc/submit": ["post"],
  "/api/admin/fraud-flags/{id}": ["patch"],
  "/api/admin/users/{id}/kyc": ["patch"],
  "/api/trades/{id}/cancel": ["post"],
  "/api/admin/trades/{id}/resolve": ["post"],
  "/api/admin/webhooks/{id}/replay": ["post"],
};

const mutablePaths = openApiDocument.paths as unknown as Record<string, Record<string, unknown>>;
for (const [route, methods] of Object.entries(routeCoverageOperations)) {
  const pathItem = mutablePaths[route] ?? {};
  for (const method of methods) {
    pathItem[method] ??= {
      summary: `${method.toUpperCase()} ${route}`,
      description: "Registered Express route. Add route-specific request and response schemas when expanding this API documentation.",
      responses: {
        default: { description: "The response status and shape are defined by the route handler." },
      },
    };
  }
  mutablePaths[route] = pathItem;
}

// ---------------------------------------------------------------------------
// Request / response examples (issue #688)
// ---------------------------------------------------------------------------
//
// Every documented operation gets a request body example (where it takes a
// body), a success response example, and examples on its inline 4xx
// responses. Shared 401/404/422/429 responses carry their examples on the
// component in `components.responses`. They are kept in one table so the
// values stay consistent across endpoints.
//
// All values are fictitious placeholders: phone numbers use the reserved
// +234 800 000 000x range, ids are made-up UUIDs, keys/XDR/JWTs are
// truncated with "...", and no real account numbers or secrets appear.

const EXAMPLE_TRADE_ID = "3f2a9c4e-7b1d-4e8a-9c2f-1a2b3c4d5e6f";
const EXAMPLE_SELLER_ID = "8b7c6d5e-4f3a-4b2c-9d1e-0f1e2d3c4b5a";
const EXAMPLE_BUYER_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const EXAMPLE_EXPORT_ID = "6e5d4c3b-2a19-4f08-8e7d-6c5b4a392817";

function exampleTrade(status: string, overrides: Record<string, unknown> = {}) {
  return {
    id: EXAMPLE_TRADE_ID,
    seller_id: EXAMPLE_SELLER_ID,
    buyer_id: status === "Active" ? null : EXAMPLE_BUYER_ID,
    asset_type: "MTN_AIRTIME",
    amount: 500,
    status,
    contract_listing_id: "42",
    escrow_tx_hash: status === "Active" ? null : "9f1c2e3d4b5a...",
    expires_at: "2026-11-22T10:00:00.000Z",
    created_at: "2026-11-21T10:00:00.000Z",
    updated_at: "2026-11-21T10:05:00.000Z",
    ...overrides,
  };
}

const EXAMPLE_LISTING = {
  id: EXAMPLE_TRADE_ID,
  seller_handle: "@airflex_2f9a",
  buyer_id: null,
  asset_type: "MTN_AIRTIME",
  amount: 500,
  status: "Active",
  contract_listing_id: "42",
  escrow_tx_hash: null,
  expires_at: "2026-11-22T10:00:00.000Z",
  created_at: "2026-11-21T10:00:00.000Z",
  updated_at: "2026-11-21T10:00:00.000Z",
};

const EXAMPLE_PAGINATION = { page: 1, limit: 20, total: 1, totalPages: 1 };

const EXAMPLE_EXPORT = {
  id: EXAMPLE_EXPORT_ID,
  status: "pending",
  format: "json",
  requestedAt: "2026-11-21T10:00:00.000Z",
  completedAt: null,
  expiresAt: null,
  statusUrl: `/api/v1/users/me/export/${EXAMPLE_EXPORT_ID}`,
  download: null,
};

export interface OperationExamples {
  /** Example JSON request body. */
  request?: unknown;
  /** Example body of the operation's success response. */
  success: { status: string; example: unknown };
  /** Examples for inline (non-$ref) error responses, keyed by status code. */
  errors?: Record<string, unknown>;
}

/** Examples keyed by "<METHOD> <path>", e.g. "POST /api/v1/trades". */
export const OPERATION_EXAMPLES: Record<string, OperationExamples> = {
  // ------------------------------------------------------------------ Health
  "GET /health": {
    success: {
      status: "200",
      example: {
        status: "ok",
        db: "ok",
        redis: "ok",
        uptime: 3600,
        version: "1.0.0",
        timestamp: "2026-11-21T10:00:00.000Z",
      },
    },
  },
  "GET /ready": {
    success: { status: "200", example: { status: "ready", db: "ok" } },
  },

  // ------------------------------------------------------------------ Auth
  "POST /api/v1/auth/request-otp": {
    request: { phone: "+2348000000001" },
    success: { status: "200", example: { message: "OTP sent successfully" } },
    errors: { "502": { error: "Failed to send OTP. Please try again." } },
  },
  "POST /api/v1/auth/verify-otp": {
    request: { phone: "+2348000000001", otp: "123456" },
    success: {
      status: "200",
      example: {
        token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
        user: {
          id: EXAMPLE_SELLER_ID,
          phone: "+2348000000001",
          stellarPublicKey: "GDEMOSELLERPUBLICKEY...",
        },
      },
    },
    errors: {
      "400": { error: "Invalid or expired OTP" },
      "502": { error: "OTP verification is temporarily unavailable" },
    },
  },
  "POST /api/v1/auth/recover": {
    request: { recoveryCode: "ABCD2345EFGH6789" },
    success: {
      status: "200",
      example: {
        token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
        message: "Recovery code accepted. Register a new phone number within 15 minutes.",
        expiresIn: "15m",
      },
    },
    errors: { "401": { error: "Invalid or already-used recovery code" } },
  },
  "POST /api/v1/auth/recover/change-phone": {
    request: { token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...", newPhone: "+2348000000002" },
    success: {
      status: "200",
      example: {
        message: "Phone number updated. Verify it with the OTP we just sent.",
        phone: "+2348000000002",
        requiresVerification: true,
      },
    },
    errors: {
      "401": { error: "Recovery token is invalid or expired" },
      "409": { error: "That phone number is already registered to another account" },
    },
  },
  "GET /api/v1/auth/recovery-codes/status": {
    success: { status: "200", example: { data: { remaining: 7 } } },
  },

  // ------------------------------------------------------------------ Trades
  "GET /api/v1/trades": {
    success: { status: "200", example: { data: [EXAMPLE_LISTING], pagination: EXAMPLE_PAGINATION } },
  },
  "POST /api/v1/trades": {
    request: { assetType: "MTN_AIRTIME", amount: 500000000, expiresInHours: 24 },
    success: { status: "201", example: { data: exampleTrade("Active") } },
  },
  "GET /api/v1/trades/{id}": {
    success: { status: "200", example: { data: exampleTrade("Active") } },
  },
  "POST /api/v1/trades/{id}/buy/prepare": {
    success: {
      status: "200",
      example: {
        data: {
          xdr: "AAAAAgAAAABDEMOUNSIGNEDENVELOPE...",
          networkPassphrase: "Test SDF Network ; September 2015",
          publicKey: "GDEMOBUYERPUBLICKEY...",
        },
      },
    },
  },
  "POST /api/v1/trades/{id}/buy": {
    request: { signedXdr: "AAAAAgAAAABDEMOSIGNEDENVELOPE..." },
    success: { status: "200", example: { data: exampleTrade("Locked") } },
  },
  "POST /api/v1/trades/{id}/confirm-delivery": {
    success: {
      status: "202",
      example: {
        message:
          "Delivery confirmation received. Payment release is being processed — " +
          "you will be notified via the event stream when complete.",
        tradeId: EXAMPLE_TRADE_ID,
      },
    },
  },
  "POST /api/v1/trades/{id}/dispute": {
    request: { reason: "Seller did not deliver the airtime after payment was locked." },
    success: {
      status: "200",
      example: {
        message: "Trade successfully disputed. An admin will review within 24 hours.",
        data: exampleTrade("Disputed"),
      },
    },
  },

  // ------------------------------------------------------------------ Wallet
  "GET /api/v1/wallet": {
    success: {
      status: "200",
      example: {
        publicKey: "GDEMOSELLERPUBLICKEY...",
        balance: "125.5000000",
        asset: "XLM",
        network: "testnet",
      },
    },
    errors: { "502": { error: "Unable to fetch wallet balance from Horizon" } },
  },
  "GET /api/v1/wallet/banks": {
    success: {
      status: "200",
      example: {
        banks: [
          { code: "044", name: "Access Bank" },
          { code: "058", name: "Guaranty Trust Bank" },
        ],
      },
    },
    errors: { "502": { error: "Unable to fetch banks from Paystack" } },
  },
  "GET /api/v1/wallet/resolve-account": {
    success: { status: "200", example: { account_name: "JANE DOE" } },
    errors: {
      "400": { error: "account_number and bank_code are required" },
      "502": { error: "Unable to resolve account with Paystack" },
    },
  },
  "POST /api/v1/wallet/withdraw": {
    request: { amount: 5000, bank_code: "058", account_number: "0000000000", account_name: "JANE DOE" },
    success: { status: "200", example: { success: true } },
    errors: {
      "400": { error: "amount must be a positive number" },
      "422": { error: "Idempotency-Key was already used with a different request body" },
    },
  },

  // ------------------------------------------------------------------ Profile
  "GET /api/v1/profile": {
    success: {
      status: "200",
      example: {
        data: {
          id: EXAMPLE_SELLER_ID,
          maskedPhone: "+234 *** *** 0001",
          createdAt: "2026-09-01T08:30:00.000Z",
          totalTradesCompleted: 5,
          stellarPublicKey: "GDEMOSELLERPUBLICKEY...",
          kycStatus: "verified",
          referralCode: "DEMOREFERRAL0001",
        },
      },
    },
  },
  "DELETE /api/v1/profile": {
    success: {
      status: "200",
      example: {
        message: "Account deletion requested. Your account will be anonymised in 30 days.",
        scheduledDeletionAt: "2026-12-21T10:00:00.000Z",
      },
    },
    errors: { "400": { error: "Account deletion is already pending" } },
  },
  "GET /api/v1/profile/trades": {
    success: {
      status: "200",
      example: {
        data: [exampleTrade("Completed")],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1 },
      },
    },
  },
  "GET /api/v1/profile/deletion-status": {
    success: {
      status: "200",
      example: { pendingDeletion: true, scheduledDeletionAt: "2026-12-21T10:00:00.000Z" },
    },
  },
  "POST /api/v1/profile/cancel-deletion": {
    success: {
      status: "200",
      example: { message: "Account deletion cancelled. Your account is restored." },
    },
    errors: { "400": { error: "No pending deletion request to cancel" } },
  },

  // ------------------------------------------------------------------ Events
  "GET /api/v1/events": {
    success: {
      status: "200",
      example: 'event: connected\ndata: {"userId":"8b7c6d5e-4f3a-4b2c-9d1e-0f1e2d3c4b5a"}\n\n',
    },
  },
  "GET /api/events": {
    success: {
      status: "200",
      example: 'event: connected\ndata: {"userId":"8b7c6d5e-4f3a-4b2c-9d1e-0f1e2d3c4b5a"}\n\n',
    },
  },

  // ------------------------------------------------------------------ Admin
  "GET /api/v1/admin/queues": {
    success: {
      status: "200",
      example: {
        queues: [
          { name: "send-notification", waiting: 0, active: 1, completed: 42, failed: 2, delayed: 0, recentFailures: [] },
        ],
      },
    },
  },
  "GET /api/v1/admin/analytics/overview": {
    success: {
      status: "200",
      example: {
        data: { totalUsers: 1240, totalTrades: 860, tradeVolume: 482500, feeRevenue: 9650, successRate: 87.5 },
      },
    },
  },
  "GET /api/v1/admin/analytics/trades/timeseries": {
    success: {
      status: "200",
      example: {
        data: [
          { date: "2026-11-20", tradeCount: 42, volume: 21000 },
          { date: "2026-11-21", tradeCount: 38, volume: 19000 },
        ],
      },
    },
    errors: { "400": { error: "Invalid query parameters" } },
  },
  "GET /api/v1/admin/analytics/assets": {
    success: {
      status: "200",
      example: {
        data: [
          { assetType: "MTN_AIRTIME", tradeCount: 310, volume: 155000 },
          { assetType: "AIRTEL_DATA", tradeCount: 120, volume: 60000 },
        ],
      },
    },
  },
  "GET /api/v1/admin/audit-logs": {
    success: {
      status: "200",
      example: {
        data: [
          {
            id: "0d1e2f3a-4b5c-4d6e-8f70-81a2b3c4d5e6",
            occurred_at: "2026-11-21T09:00:00.000Z",
            actor_id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
            actor_role: "admin",
            action: "trade.dispute_resolved",
            target_type: "trade",
            target_id: EXAMPLE_TRADE_ID,
            before_value: { status: "Disputed" },
            after_value: { status: "Completed" },
            metadata: { requestId: "4f3c2b1a-0000-4000-8000-00000000abcd" },
          },
        ],
        pagination: EXAMPLE_PAGINATION,
      },
    },
    errors: { "400": { error: "Invalid query parameters" } },
  },
  "GET /api/v1/users/me/export": {
    success: {
      status: "202",
      example: { message: "Your data export is being prepared.", export: EXAMPLE_EXPORT },
    },
    errors: {
      "429": {
        error: "A data export was already requested in the last 24 hours",
        retryAfterSeconds: 43200,
        export: EXAMPLE_EXPORT,
      },
    },
  },
  "GET /api/v1/users/me/export/{exportId}": {
    success: {
      status: "200",
      example: {
        export: {
          ...EXAMPLE_EXPORT,
          status: "ready",
          completedAt: "2026-11-21T10:02:00.000Z",
          expiresAt: "2026-11-28T10:02:00.000Z",
          download: {
            url: `/api/v1/users/me/export/${EXAMPLE_EXPORT_ID}/download?expires=1795255200&signature=...`,
            expiresAt: "2026-11-21T10:17:00.000Z",
          },
        },
      },
    },
    errors: { "400": { error: "Invalid export id" } },
  },
  "GET /api/v1/users/me/export/{exportId}/download": {
    success: {
      status: "200",
      example: {
        exportedAt: "2026-11-21T10:02:00.000Z",
        account: { id: EXAMPLE_SELLER_ID, maskedPhone: "+234 *** *** 0001" },
        trades: [],
        redactions: ["stellar_secret_key", "otp_hashes"],
      },
    },
  },
};

interface MediaTypeObject {
  schema?: unknown;
  example?: unknown;
}
interface OperationObject {
  requestBody?: { content?: Record<string, MediaTypeObject> };
  responses?: Record<string, { $ref?: string; content?: Record<string, MediaTypeObject> }>;
}

/** The single media type a request/response is documented with. */
function primaryMediaType(content: Record<string, MediaTypeObject> | undefined): MediaTypeObject | undefined {
  if (!content) return undefined;
  return content["application/json"] ?? content["text/event-stream"];
}

for (const [key, examples] of Object.entries(OPERATION_EXAMPLES)) {
  const [method, ...rest] = key.split(" ");
  const route = rest.join(" ");
  const operation = mutablePaths[route]?.[method!.toLowerCase()] as OperationObject | undefined;
  // A typo here only drops examples; openapi.examples.test.ts fails on it.
  if (!operation) continue;

  const requestMedia = primaryMediaType(operation.requestBody?.content);
  if (requestMedia && examples.request !== undefined) requestMedia.example ??= examples.request;

  const successMedia = primaryMediaType(operation.responses?.[examples.success.status]?.content);
  if (successMedia) successMedia.example ??= examples.success.example;

  for (const [status, example] of Object.entries(examples.errors ?? {})) {
    const errorMedia = primaryMediaType(operation.responses?.[status]?.content);
    if (errorMedia) errorMedia.example ??= example;
  }
}
