/**
 * health.test.ts
 *
 * Tests for GET /health endpoint reporting DB and Redis connectivity (issue #626).
 * Also covers pool stats fields (issue #680).
 */

import request from "supertest";

// Mock the broken auth route so the full app can compile in tests.
// auth.ts imports symbols from rateLimitOtp that don't exist yet.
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
import * as poolModule from "../db/pool";
import { cache } from "../services/cache";

describe("GET /health (issue #626)", () => {
  let querySpy: jest.SpyInstance;
  let cachePingSpy: jest.SpyInstance;

  const originalRedisUrl = process.env["REDIS_URL"];

  beforeEach(() => {
    // Redis is only probed when REDIS_URL is configured (issue #633); the
    // ping itself is stubbed, so no connection is attempted.
    process.env["REDIS_URL"] = "redis://localhost:6379";
    querySpy = jest.spyOn(poolModule, "query").mockImplementation(async () => {
      return { rows: [{ "?column?": 1 }] } as any;
    });
    cachePingSpy = jest.spyOn(cache, "ping").mockResolvedValue(true);
  });

  afterEach(() => {
    if (originalRedisUrl === undefined) delete process.env["REDIS_URL"];
    else process.env["REDIS_URL"] = originalRedisUrl;
    querySpy.mockRestore();
    cachePingSpy.mockRestore();
  });

  it("returns 200 with status, db ok, redis ok, uptime, and version when healthy", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.db).toBe("ok");
    expect(res.body.redis).toBe("ok");
    expect(typeof res.body.uptime).toBe("number");
    expect(res.body.version).toBeDefined();
    expect(querySpy).toHaveBeenCalledWith("SELECT 1");
    expect(cachePingSpy).toHaveBeenCalled();
  });

  it("exposes connection pool metrics (issue #680)", async () => {
    const statsSpy = jest.spyOn(poolModule, "getPoolStats").mockReturnValue({
      max: 20,
      total: 7,
      active: 5,
      idle: 2,
      waiting: 0,
    });

    const res = await request(app).get("/health");

    expect(res.body.pool).toEqual({ max: 20, total: 7, active: 5, idle: 2, waiting: 0 });
    statsSpy.mockRestore();
  });

  it("pool stats include total, idle, and waiting fields", async () => {
    const statsSpy = jest.spyOn(poolModule, "getPoolStats").mockReturnValue({
      max: 10,
      total: 4,
      active: 3,
      idle: 1,
      waiting: 2,
    });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(typeof res.body.pool.total).toBe("number");
    expect(typeof res.body.pool.idle).toBe("number");
    expect(typeof res.body.pool.waiting).toBe("number");
    expect(res.body.pool.total).toBe(4);
    expect(res.body.pool.idle).toBe(1);
    expect(res.body.pool.waiting).toBe(2);
    statsSpy.mockRestore();
  });

  it("returns null pool stats when getPoolStats throws", async () => {
    const statsSpy = jest.spyOn(poolModule, "getPoolStats").mockImplementation(() => {
      throw new Error("stats unavailable");
    });

    const res = await request(app).get("/health");

    expect(res.body.pool).toBeNull();
    statsSpy.mockRestore();
  });

  it("returns 503 with db error when DB is unreachable", async () => {
    querySpy.mockRejectedValueOnce(new Error("Database connection refused"));

    const res = await request(app).get("/health");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("error");
    expect(res.body.db).toBe("error");
    expect(res.body.redis).toBe("ok");
  });

  it("returns 503 with redis error when Redis is unreachable", async () => {
    cachePingSpy.mockResolvedValueOnce(false);

    const res = await request(app).get("/health");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("error");
    expect(res.body.db).toBe("ok");
    expect(res.body.redis).toBe("error");
  });

  it("reports redis as disabled and stays healthy when REDIS_URL is unset", async () => {
    delete process.env["REDIS_URL"];

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.redis).toBe("disabled");
    expect(cachePingSpy).not.toHaveBeenCalled();
  });
});
