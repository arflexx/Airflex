/**
 * analytics.test.ts
 *
 * Regression tests for issue #318: platform-level analytics must not be
 * publicly reachable. All three endpoints are gated by
 * `authenticate` + `authorize("admin")`; unauthenticated requests are
 * rejected with 401 before any handler (or DB query) runs.
 *
 * Also covers issue #818: duplicate analytics events must return 409.
 */

import request from "supertest";
import jwt from "jsonwebtoken";

// Shim required env vars for test (mirrors docs.test.ts)
process.env["JWT_SECRET"] = "test-secret";
process.env["DATABASE_URL"] = "postgresql://test:test@localhost/test";
process.env["ESCROW_CONTRACT_ADDRESS"] = "CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP";
process.env["ENCRYPTION_KEY"] = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
process.env["STELLAR_SERVER_SECRET"] = "SAIXYZSSAQUEJO3Z3LUQ4PM3VVDK3DIO55V76ORFO6HH2VULC43AFHZX";
process.env["PLATFORM_TREASURY_USER_ID"] = "00000000-0000-0000-0000-000000000000";
process.env["NODE_ENV"] = "development";

const mockQuery = jest.fn();

jest.mock("../db", () => ({
  __esModule: true,
  default: {
    query: (...args: any[]) => mockQuery(...args),
    connect: jest.fn(),
  },
}));

// auth.ts imports symbols from rateLimitOtp that don't exist yet; stub the
// whole auth router so the full app can compile in tests.
jest.mock("../routes/auth", () => {
  const { Router } = require("express");
  return { __esModule: true, default: Router() };
});

// rateLimitOtp imports getOtpLockout from cache which doesn't exist yet.
jest.mock("../middleware/rateLimitOtp", () => ({
  rateLimitOtp: (_req: any, _res: any, next: any) => next(),
  enforceOtpRateLimit: jest.fn().mockResolvedValue(true),
  OTP_MAX_FAILED_ATTEMPTS: 5,
  OTP_LOCKOUT_SECONDS: 900,
  otpFailureKey: jest.fn(),
  otpLockKey: jest.fn(),
  recordFailedOtpAttempt: jest.fn(),
  resetOtpFailures: jest.fn(),
  getOtpLockExpiry: jest.fn(),
}));

// trades.ts has pre-existing TS errors; stub it so the full app compiles.
jest.mock("../routes/trades", () => {
  const { Router } = require("express");
  return { __esModule: true, default: Router(), invalidateTradesListCache: jest.fn() };
});

import app from "../index";

const JWT_SECRET = process.env["JWT_SECRET"]!;

const ANALYTICS_PATHS = [
  "/api/v1/admin/analytics/overview",
  "/api/v1/admin/analytics/trades/timeseries",
  "/api/v1/admin/analytics/assets",
];

describe("analytics routes (#318)", () => {
  it.each(ANALYTICS_PATHS)("GET %s without a token returns 401", async (path) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(401);
  });

  it("rejects a malformed Authorization header with 401", async () => {
    const res = await request(app)
      .get("/api/v1/admin/analytics/overview")
      .set("Authorization", "NotBearer abc123");
    expect(res.status).toBe(401);
  });

  it("rejects an invalid JWT with 401", async () => {
    const res = await request(app)
      .get("/api/v1/admin/analytics/overview")
      .set("Authorization", "Bearer this-is-not-a-valid-token");
    expect(res.status).toBe(401);
  });
});

describe("POST /api/v1/admin/analytics/events — duplicate event prevention (issue #818)", () => {
  const adminToken = jwt.sign(
    { sub: "aa000000-0000-0000-0000-000000000000", role: "admin", tokenVersion: 1 },
    JWT_SECRET,
    { expiresIn: "1h", issuer: "airflex-server", audience: "airflex-client" }
  );

  /** Queues the two DB calls that authenticate + authorize make. */
  function mockAdminAuth(): void {
    // authenticate: token_version lookup
    mockQuery.mockResolvedValueOnce({ rows: [{ token_version: 1 }] });
    // authorize("admin"): role lookup
    mockQuery.mockResolvedValueOnce({ rows: [{ role: "admin" }] });
  }

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it("requires authentication — returns 401 without a token", async () => {
    const res = await request(app)
      .post("/api/v1/admin/analytics/events")
      .send({ event_type: "trade.viewed" });
    expect(res.status).toBe(401);
  });

  it("returns 400 when event_type is missing", async () => {
    mockAdminAuth();
    const res = await request(app)
      .post("/api/v1/admin/analytics/events")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/event_type/i);
  });

  it("returns 201 and the new event record on success", async () => {
    mockAdminAuth();
    const newEvent = {
      id: "11111111-1111-1111-1111-111111111111",
      created_at: new Date().toISOString(),
    };
    mockQuery.mockResolvedValueOnce({ rows: [newEvent] });

    const res = await request(app)
      .post("/api/v1/admin/analytics/events")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ event_type: "trade.viewed", user_id: "user-1", metadata: { tradeId: "t1" } });

    expect(res.status).toBe(201);
    expect(res.body.data.id).toBe(newEvent.id);
  });

  it("returns 409 Conflict when the same (event_type, user_id, second) already exists", async () => {
    mockAdminAuth();

    // Simulate Postgres unique-violation (SQLSTATE 23505)
    const duplicateError = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
    });
    mockQuery.mockRejectedValueOnce(duplicateError);

    const res = await request(app)
      .post("/api/v1/admin/analytics/events")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ event_type: "trade.viewed", user_id: "user-1" });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/duplicate/i);
  });
});
