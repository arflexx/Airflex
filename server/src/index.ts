import "dotenv/config";
import "express-async-errors";
// Load contract IDs early — emits startup warnings if addresses are missing
import "./config/contracts";
import express, { Request, Response } from "express";
import helmet from "helmet";
import morgan from "morgan";
import { registerRoutes } from "./routes";
import { initJobQueue } from "./jobs";
import logger from "./utils/logger";
import { errorHandler } from "./middleware/errorHandler";
import { apiVersion } from "./middleware/apiVersion";
import { requestId } from "./middleware/requestId";
import { pool, query } from "./db/pool";
import { cache } from "./services/cache";
import { checkHealth } from "./services/health";
import { startEscrowEventSubscription } from "./services/stellar";

import { assertEnvValid } from "./config/validateEnv";
import { corsMiddleware } from "./config/cors";

const isTest =
  process.env["NODE_ENV"] === "test" ||
  process.env["JEST_WORKER_ID"] !== undefined;

// Start of server initialisation, used for the server_startup_ms log (issue #843).
const startupStartedAt = Date.now();

try {
  assertEnvValid();
} catch (envErr) {
  if (!isTest) {
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Database connection test on startup
// ---------------------------------------------------------------------------

if (!isTest) {
  const testQueryText = "SELECT 1";
  pool.query(testQueryText)
    .then(() => {
      logger.info({ query: testQueryText }, "Database connection validated");
    })
    .catch((err) => {
      logger.error(
        `[startup] Database connection failed: ${err.message}\n` +
          "Verify DATABASE_URL is correct and PostgreSQL is reachable.\n" +
          "Server exiting."
      );
      process.exit(1);
    });
}

// ---------------------------------------------------------------------------
// Redis connection test on startup
// ---------------------------------------------------------------------------

if (!isTest && (process.env["NODE_ENV"] === "production" || process.env["REDIS_URL"])) {
  cache
    .checkReady()
    .then(() => {
      logger.info("[cache] Redis connection validated at startup");
    })
    .catch((err) => {
      logger.fatal(
        `[startup] FATAL: Redis is unavailable at startup: ${(err as Error).message}\n` +
          "Verify REDIS_URL is reachable. Server exiting."
      );
      console.error(`[FATAL] Redis is unavailable at startup: ${(err as Error).message}`);
      process.exit(1);
    });
}

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------

const app = express();
const PORT = parseInt(process.env["PORT"] ?? "3001", 10);
if (!Number.isFinite(PORT) || !Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  console.error(
    `[startup] Invalid PORT value: "${process.env["PORT"] ?? ""}". Must be an integer between 1024 and 65535.`
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

// Generate per-request UUID for correlation (must be first middleware)
app.use(requestId);

// Security headers
app.use(helmet());

// CORS — explicit origin allowlist from CORS_ALLOWED_ORIGINS; wildcard is
// rejected in production (see config/cors.ts). Preflights are terminated in
// routes/index.ts.
app.use(corsMiddleware());

// Access logging (issue #675). Each request is written through the
// structured logger with its requestId, instead of morgan's own text line.
// (The previous 'combined :request-id' string was not a predefined morgan
// format, so it logged the literal word "combined" followed by the id.)
// Returning undefined from the format function tells morgan to write nothing.
app.use(
  morgan((tokens, req: Request, res: Response) => {
    const requestId = (res.locals as { requestId?: string }).requestId;
    const status = Number(tokens["status"]?.(req, res)) || undefined;
    const responseTimeMs = Number(tokens["response-time"]?.(req, res)) || undefined;
    const method = tokens["method"]?.(req, res);
    const url = tokens["url"]?.(req, res);
    logger.info(
      {
        requestId,
        method,
        url,
        status,
        responseTimeMs,
        contentLength: tokens["res"]?.(req, res, "content-length"),
        remoteAddr: tokens["remote-addr"]?.(req, res),
        userAgent: tokens["user-agent"]?.(req, res),
      },
      `${method} ${url} ${status ?? "-"} ${responseTimeMs ?? "-"}ms`
    );
    return undefined;
  })
);

// JSON body parsing.
//
// `verify` stashes the exact bytes received. The Paystack webhook signs the
// raw body, and re-serialising the parsed object reorders keys and changes
// whitespace, producing a different HMAC for a genuine request - so the
// signature check needs the original bytes, not req.body. See routes/webhooks.
// Body size limit: configurable via MAX_BODY_SIZE env var, defaults to 1mb.
// File uploads (KYC documents) go through busboy as multipart and are not affected.
const MAX_BODY_SIZE = process.env["MAX_BODY_SIZE"] ?? "1mb";
app.use(
  express.json({
    limit: MAX_BODY_SIZE,
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

// Inject X-Api-Version header on every response
app.use(apiVersion);

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.get("/ready", async (_req: Request, res: Response) => {
  try {
    await query("SELECT 1");
    res.status(200).json({ status: "ready", db: "ok" });
  } catch {
    res.status(503).json({ status: "not ready", db: "error" });
  }
});

registerRoutes(app);

// ---------------------------------------------------------------------------
// 404 handler
// ---------------------------------------------------------------------------

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

// ---------------------------------------------------------------------------
// Global error handler  (must be last)
// ---------------------------------------------------------------------------

app.use(errorHandler);

// All middleware and routes are registered — record how long initialisation took.
logger.info(
  { server_startup_ms: Date.now() - startupStartedAt },
  "Server initialisation complete"
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

if (!isTest) {
  app.listen(PORT, () => {
    logger.info(
      { port: PORT, env: process.env["NODE_ENV"] ?? "development" },
      "AirFlex API started"
    );

    // Initialise background job queue (Redis-backed or in-process fallback)
    initJobQueue();

    // Follow on-chain escrow events (opt-in via ESCROW_EVENTS_ENABLED)
    startEscrowEventSubscription();
  });
}

export default app;
