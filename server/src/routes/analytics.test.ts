/**
 * analytics.test.ts
 *
 * Tests for analytics endpoints (issues #318, #824, #821):
 *   - All routes are admin-only (401 without token, 403 for non-admin).
 *   - GET /admin/analytics?groupBy=asset returns per-asset-type volume (#824).
 *   - GET /admin/analytics without groupBy returns flat totals (#824).
 *   - GET /admin/analytics?groupBy=<invalid> returns 400 (#824).
 *   - GET /admin/stats returns summary stats for admins (#821).
 *   - GET /admin/stats rejects unauthenticated and non-admin callers (#821).
 */

import request from "supertest";
import express from "express";
import jwt from "jsonwebtoken";

const JWT_SECRET = "test-secret-key-12345678901234567890123456789012";
process.env["JWT_SECRET"] = JWT_SECRET;
process.env["DATABASE_URL"] = "postgresql://test:test@localhost/test";
process.env["ESCROW_CONTRACT_ADDRESS"] = "CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP";
process.env["ENCRYPTION_KEY"] = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
process.env["STELLAR_SERVER_SECRET"] = "SAIXYZSSAQUEJO3Z3LUQ4PM3VVDK3DIO55V76ORFO6HH2VULC43AFHZX";
process.env["PLATFORM_TREASURY_USER_ID"] = "00000000-0000-0000-0000-000000000000";
process.env["NODE_ENV"] = "development";

const mockQuery = jest.fn();
jest.mock("../db", () => ({
  __esModule: true,
  default: { query: (...args: any[]) => mockQuery(...args) },
}));

// Cache.remember must execute the factory (no-op TTL) in tests.
jest.mock("../services/cache", () => ({
  cache: {
    remember: jest.fn().mockImplementation(async (_key: string, _ttl: number, factory: () => Promise<unknown>) => factory()),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue(true),
  },
}));

import analyticsRouter from "./analytics";

const app = express();
app.use(express.json());
app.use("/api/v1/admin", analyticsRouter);

// ---------------------------------------------------------------------------
// Token factories
// ---------------------------------------------------------------------------

function makeToken(role: string): string {
  const userId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  return jwt.sign({ sub: userId, tokenVersion: 1 }, JWT_SECRET, { expiresIn: "1h" });
}

/** Wire authenticate (token_version) + authorize (role) mock queries. */
function mockAuth(role: string): void {
  mockQuery
    .mockResolvedValueOnce({ rows: [{ token_version: 1 }] })   // authenticate
    .mockResolvedValueOnce({ rows: [{ role }] });               // authorize
}

// ---------------------------------------------------------------------------
// Legacy unauthenticated access guard (issue #318)
// ---------------------------------------------------------------------------

const ANALYTICS_PATHS = [
  "/api/v1/admin/analytics/overview",
  "/api/v1/admin/analytics/trades/timeseries",
  "/api/v1/admin/analytics/assets",
  "/api/v1/admin/analytics",
  "/api/v1/admin/stats",
];

describe("analytics routes — auth guards (#318, #821, #824)", () => {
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

  it("rejects a non-admin user on /admin/analytics/overview with 403", async () => {
    mockQuery.mockReset();
    mockAuth("user");
    const token = makeToken("user");
    const res = await request(app)
      .get("/api/v1/admin/analytics/overview")
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it("rejects a non-admin user on /admin/stats with 403 (#821)", async () => {
    mockQuery.mockReset();
    mockAuth("user");
    const token = makeToken("user");
    const res = await request(app)
      .get("/api/v1/admin/stats")
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Issue #824 — GET /admin/analytics?groupBy=asset
// ---------------------------------------------------------------------------

describe("GET /api/v1/admin/analytics?groupBy=asset (#824)", () => {
  const adminToken = jwt.sign(
    { sub: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", tokenVersion: 1 },
    JWT_SECRET,
    { expiresIn: "1h" }
  );

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it("returns per-asset breakdown for groupBy=asset", async () => {
    mockAuth("admin");
    // DB response from pool.query inside the cache factory
    mockQuery.mockResolvedValueOnce({
      rows: [
        { assetType: "USDC", tradeCount: "42", volume: "98000.50" },
        { assetType: "XLM",  tradeCount: "17", volume: "23000.00" },
      ],
    });

    const res = await request(app)
      .get("/api/v1/admin/analytics?groupBy=asset")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("data");
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data).toHaveLength(2);

    const usdc = res.body.data[0];
    expect(usdc.assetType).toBe("USDC");
    expect(usdc.tradeCount).toBe(42);
    expect(usdc.volume).toBe(98000.5);

    const xlm = res.body.data[1];
    expect(xlm.assetType).toBe("XLM");
    expect(xlm.tradeCount).toBe(17);
    expect(xlm.volume).toBe(23000);
  });

  it("returns flat totals when groupBy is omitted", async () => {
    mockAuth("admin");
    mockQuery.mockResolvedValueOnce({
      rows: [{ totalTrades: "100", tradeVolume: "500000.00" }],
    });

    const res = await request(app)
      .get("/api/v1/admin/analytics")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveProperty("totalTrades", 100);
    expect(res.body.data).toHaveProperty("tradeVolume", 500000);
  });

  it("returns 400 for an unsupported groupBy value", async () => {
    mockAuth("admin");

    const res = await request(app)
      .get("/api/v1/admin/analytics?groupBy=user")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/groupBy/i);
  });

  it("returns an empty array when no trades exist", async () => {
    mockAuth("admin");
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await request(app)
      .get("/api/v1/admin/analytics?groupBy=asset")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Issue #821 — GET /admin/stats
// ---------------------------------------------------------------------------

describe("GET /api/v1/admin/stats (#821)", () => {
  const adminToken = jwt.sign(
    { sub: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", tokenVersion: 1 },
    JWT_SECRET,
    { expiresIn: "1h" }
  );

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it("returns summary stats for an admin", async () => {
    mockAuth("admin");
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          totalUsers: "1500",
          activeTrades: "23",
          totalVolumeNgn: "12345678.99",
          pendingKyc: "7",
        },
      ],
    });

    const res = await request(app)
      .get("/api/v1/admin/stats")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      totalUsers:     1500,
      activeTrades:   23,
      totalVolumeNgn: 12345679,  // rounded to 2dp: Math.round(12345678.99 * 100 + ε) / 100
      pendingKyc:     7,
    });
  });

  it("returns zeroes when the platform has no data", async () => {
    mockAuth("admin");
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          totalUsers: "0",
          activeTrades: "0",
          totalVolumeNgn: null,
          pendingKyc: "0",
        },
      ],
    });

    const res = await request(app)
      .get("/api/v1/admin/stats")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.totalUsers).toBe(0);
    expect(res.body.activeTrades).toBe(0);
    expect(res.body.totalVolumeNgn).toBe(0);
    expect(res.body.pendingKyc).toBe(0);
  });

  it("requires authentication (401)", async () => {
    const res = await request(app).get("/api/v1/admin/stats");
    expect(res.status).toBe(401);
  });

  it("requires admin role (403 for non-admin)", async () => {
    mockAuth("user");
    const token = jwt.sign(
      { sub: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" }
    );
    const res = await request(app)
      .get("/api/v1/admin/stats")
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it("super_admin can also access /admin/stats", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ token_version: 1 }] })
      .mockResolvedValueOnce({ rows: [{ role: "super_admin" }] });
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          totalUsers: "10",
          activeTrades: "2",
          totalVolumeNgn: "0",
          pendingKyc: "1",
        },
      ],
    });
    const superToken = jwt.sign(
      { sub: "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa", tokenVersion: 1 },
      JWT_SECRET,
      { expiresIn: "1h" }
    );
    const res = await request(app)
      .get("/api/v1/admin/stats")
      .set("Authorization", `Bearer ${superToken}`);
    expect(res.status).toBe(200);
  });
});
