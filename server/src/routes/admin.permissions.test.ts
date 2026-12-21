/**
 * admin.permissions.test.ts
 *
 * Tests for GET /api/v1/admin/permissions (issue #674).
 *
 * Mounted in a minimal Express app that imports only the admin router so the
 * test does not depend on the full app bootstrap (which pulls in routes that
 * have pre-existing TS compilation issues unrelated to this feature).
 */

import request from "supertest";
import express from "express";
import jwt from "jsonwebtoken";

const JWT_SECRET = "test-secret-key-12345678901234567890123456789012";
process.env["JWT_SECRET"] = JWT_SECRET;

const mockQuery = jest.fn();

jest.mock("../db", () => ({
  __esModule: true,
  default: {
    query: (...args: any[]) => mockQuery(...args),
    connect: jest.fn(),
  },
}));

// admin.ts imports invalidateTradesListCache from ./trades; mock it so the
// broken TS in trades.ts does not prevent this suite from compiling.
jest.mock("./trades", () => ({
  invalidateTradesListCache: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../services/stellar", () => ({
  resolveDispute: jest.fn(),
}));

jest.mock("../services/fraudDetection", () => ({
  FraudDetectionService: {
    getFlaggedAccounts: jest.fn(),
    listFraudFlags: jest.fn(),
    reviewFraudFlag: jest.fn(),
  },
  calculateRiskScore: jest.fn().mockReturnValue(0),
}));

import adminRouter from "./admin";

const app = express();
app.use(express.json());
app.use("/api/v1/admin", adminRouter);

describe("GET /api/v1/admin/permissions (issue #674)", () => {
  const superAdminToken = jwt.sign(
    { sub: "aa000000-0000-0000-0000-000000000000", role: "super_admin", tokenVersion: 1 },
    JWT_SECRET,
    { expiresIn: "1h", issuer: "airflex-server", audience: "airflex-client" }
  );
  const adminToken = jwt.sign(
    { sub: "bb000000-0000-0000-0000-000000000000", role: "admin", tokenVersion: 1 },
    JWT_SECRET,
    { expiresIn: "1h", issuer: "airflex-server", audience: "airflex-client" }
  );

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it("requires authentication — returns 401 without a token", async () => {
    const res = await request(app).get("/api/v1/admin/permissions");
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("requires SUPER_ADMIN role — returns 403 for a regular admin", async () => {
    // authenticate: token_version lookup
    mockQuery.mockResolvedValueOnce({ rows: [{ token_version: 1 }] });
    // authorize("super_admin"): role lookup — returns plain admin
    mockQuery.mockResolvedValueOnce({ rows: [{ role: "admin" }] });

    const res = await request(app)
      .get("/api/v1/admin/permissions")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(403);
  });

  it("returns all defined permission keys and values for a super_admin", async () => {
    // authenticate: token_version lookup
    mockQuery.mockResolvedValueOnce({ rows: [{ token_version: 1 }] });
    // authorize("super_admin"): role lookup
    mockQuery.mockResolvedValueOnce({ rows: [{ role: "super_admin" }] });

    const res = await request(app)
      .get("/api/v1/admin/permissions")
      .set("Authorization", `Bearer ${superAdminToken}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.permissions)).toBe(true);

    // Every entry must have a key and a value string
    for (const entry of res.body.permissions as Array<{ key: string; value: string }>) {
      expect(typeof entry.key).toBe("string");
      expect(typeof entry.value).toBe("string");
    }

    // The response must expose every AdminPermission value
    const values = (res.body.permissions as Array<{ value: string }>).map((p) => p.value);
    expect(values).toEqual(
      expect.arrayContaining([
        "queues.view",
        "trades.view",
        "trades.resolve",
        "users.view",
        "users.kyc_approve",
        "fraud_flags.view",
        "fraud_flags.review",
        "webhooks.view",
        "webhooks.replay",
        "audit_logs.view",
      ])
    );

    // No duplicate values
    expect(new Set(values).size).toBe(values.length);
  });
});
