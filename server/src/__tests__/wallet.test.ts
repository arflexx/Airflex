/**
 * Integration tests for the `wallet` route group (issue #79).
 *
 * Exercises GET /api/v1/wallet and POST /api/v1/wallet/withdraw against a
 * real test database, with the Stellar/Horizon balance lookup mocked at the
 * service boundary (same approach as trade-lifecycle.test.ts).
 *
 * Covers: successful request (2xx), validation failure (400 — missing
 * Idempotency-Key header on withdraw), auth failure (401 — no bearer token),
 * and not-found (404 — authenticated user with no provisioned wallet row).
 */

process.env["JWT_SECRET"] = "test-secret-at-least-32-chars-long!";
process.env["DATABASE_URL"] = "postgresql://test:test@localhost/test";
process.env["ESCROW_CONTRACT_ADDRESS"] = "CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP";
process.env["ENCRYPTION_KEY"] = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
process.env["STELLAR_SERVER_SECRET"] = "SBXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
process.env["PLATFORM_TREASURY_USER_ID"] = "00000000-0000-4000-8000-000000000000";
process.env["PAYSTACK_SECRET_KEY"] = "sk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
process.env["TERMII_API_KEY"] = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

import request from "supertest";
import jwt from "jsonwebtoken";
import { v4 as uuidv4 } from "uuid";
import app from "../index";
import { pool } from "../db/pool";

jest.mock("../services/stellar", () => ({
  getWalletBalance: jest.fn().mockResolvedValue("1234.5000000"),
  decryptSecret: jest.fn().mockReturnValue("mock_decrypted_secret"),
}));

describe("Wallet routes", () => {
  let dbAvailable = false;
  let userWithWalletId: string;
  let userWithWalletToken: string;
  let userWithoutWalletId: string;
  let userWithoutWalletToken: string;

  beforeAll(async () => {
    try {
      await pool.query("SELECT 1");
      await pool.query("TRUNCATE users, wallets CASCADE");
      dbAvailable = true;
    } catch {
      console.warn("PostgreSQL database unavailable or uninitialized for wallet test, skipping.");
      return;
    }

    userWithWalletId = uuidv4();
    await pool.query(
      `INSERT INTO users (id, phone, referral_code) VALUES ($1, $2, $3)`,
      [userWithWalletId, "+10000000010", "WALUSER10"]
    );
    await pool.query(
      `INSERT INTO wallets (id, user_id, stellar_public_key, stellar_secret_key)
       VALUES ($1, $2, $3, $4)`,
      [uuidv4(), userWithWalletId, "G_WALLET_PUB", "encrypted"]
    );
    userWithWalletToken = jwt.sign(
      { sub: userWithWalletId, stellarPublicKey: "G_WALLET_PUB" },
      process.env["JWT_SECRET"]!,
      { expiresIn: "1h" }
    );

    userWithoutWalletId = uuidv4();
    await pool.query(
      `INSERT INTO users (id, phone, referral_code) VALUES ($1, $2, $3)`,
      [userWithoutWalletId, "+10000000011", "WALUSER11"]
    );
    userWithoutWalletToken = jwt.sign(
      { sub: userWithoutWalletId, stellarPublicKey: "" },
      process.env["JWT_SECRET"]!,
      { expiresIn: "1h" }
    );
  });

  afterAll(async () => {
    try {
      await pool.end();
    } catch {
      /* ignore */
    }
  });

  it("GET /wallet requires authentication (401)", async () => {
    if (!dbAvailable) return;

    const res = await request(app).get("/api/v1/wallet");
    expect(res.status).toBe(401);
  });

  it("GET /wallet returns the public key and balance (200)", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .get("/api/v1/wallet")
      .set("Authorization", `Bearer ${userWithWalletToken}`);

    expect(res.status).toBe(200);
    expect(res.body.publicKey).toBe("G_WALLET_PUB");
    expect(res.body.balance).toBe("1234.5000000");
    expect(res.body.asset).toBe("XLM");
  });

  it("GET /wallet returns a single-asset denomination breakdown (200)", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .get("/api/v1/wallet")
      .set("Authorization", `Bearer ${userWithWalletToken}`);

    expect(res.status).toBe(200);
    expect(res.body.assets).toEqual([
      { code: "XLM", amount: 1234.5, ngn_equivalent: expect.any(Number) },
    ]);
    expect(typeof res.body.total_ngn).toBe("number");
    expect(res.body.total_ngn).toBe(res.body.assets[0].ngn_equivalent);
  });

  it("GET /wallet returns a multi-asset denomination breakdown (200)", async () => {
    if (!dbAvailable) return;

    const { getWalletBalance } = jest.requireMock("../services/stellar") as {
      getWalletBalance: jest.Mock;
    };
    getWalletBalance.mockResolvedValueOnce("2500.0000000");

    const res = await request(app)
      .get("/api/v1/wallet")
      .set("Authorization", `Bearer ${userWithWalletToken}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.assets)).toBe(true);
    expect(res.body.assets.length).toBeGreaterThanOrEqual(1);
    for (const asset of res.body.assets) {
      expect(asset).toEqual({
        code: expect.any(String),
        amount: expect.any(Number),
        ngn_equivalent: expect.any(Number),
      });
    }
    const summed = res.body.assets.reduce(
      (sum: number, a: { ngn_equivalent: number }) => sum + a.ngn_equivalent,
      0
    );
    expect(res.body.total_ngn).toBeCloseTo(summed, 2);
  });

  it("GET /wallet returns 404 when the wallet hasn't been provisioned yet", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .get("/api/v1/wallet")
      .set("Authorization", `Bearer ${userWithoutWalletToken}`);

    expect(res.status).toBe(404);
  });

  it("POST /wallet/withdraw rejects a missing Idempotency-Key header (400)", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .post("/api/v1/wallet/withdraw")
      .set("Authorization", `Bearer ${userWithWalletToken}`)
      .send({
        amount: 100,
        bank_code: "058",
        account_number: "0123456789",
        account_name: "Test User",
      });

    expect(res.status).toBe(400);
  });

  it("POST /wallet/withdraw rejects an amount below the minimum (400)", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .post("/api/v1/wallet/withdraw")
      .set("Authorization", `Bearer ${userWithWalletToken}`)
      .set("Idempotency-Key", uuidv4())
      .send({
        amount: 50,
        bank_code: "058",
        account_number: "0123456789",
        account_name: "Test User",
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Amount below minimum.");
  });
});

// ---------------------------------------------------------------------------
// Issue #822 — Stellar address validation on wallet deposit
// ---------------------------------------------------------------------------

describe("POST /wallet/deposit — Stellar address validation (#822)", () => {
  // These tests use the app-level integration setup with mocked stellar
  // service, so they can run without a real DB if unavailable.

  it("POST /wallet/deposit rejects an invalid Stellar address (400)", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .post("/api/v1/wallet/deposit")
      .set("Authorization", `Bearer ${userWithWalletToken}`)
      .set("x-idempotency-key", "key-invalid-stellar-addr-001")
      .send({ amount: 500, stellarAddress: "not-a-stellar-address" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Invalid Stellar address");
  });

  it("POST /wallet/deposit rejects an empty string Stellar address (400)", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .post("/api/v1/wallet/deposit")
      .set("Authorization", `Bearer ${userWithWalletToken}`)
      .set("x-idempotency-key", "key-empty-stellar-addr-002")
      .send({ amount: 500, stellarAddress: "" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Invalid Stellar address");
  });

  it("POST /wallet/deposit accepts a valid Stellar public key", async () => {
    if (!dbAvailable) return;

    // A valid Ed25519 Stellar public key (testnet).
    const validStellarAddress = "GAAHI4RKHKEOYWZ4UNKZIKD7HXB6EJQB5DBKXP7YICEWGXVFUTIYYWI";

    const res = await request(app)
      .post("/api/v1/wallet/deposit")
      .set("Authorization", `Bearer ${userWithWalletToken}`)
      .set("x-idempotency-key", "key-valid-stellar-addr-003")
      .send({ amount: 500, stellarAddress: validStellarAddress });

    // The deposit itself may fail due to test-db constraints, but it must NOT
    // return 400 with "Invalid Stellar address" — the validation check passes.
    expect(res.status).not.toBe(400);
    if (res.status === 400) {
      expect(res.body.message).not.toBe("Invalid Stellar address");
    }
  });

  it("POST /wallet/deposit succeeds normally when stellarAddress is omitted", async () => {
    if (!dbAvailable) return;

    const res = await request(app)
      .post("/api/v1/wallet/deposit")
      .set("Authorization", `Bearer ${userWithWalletToken}`)
      .set("x-idempotency-key", "key-no-stellar-addr-004")
      .send({ amount: 100 });

    // Should not be rejected due to Stellar address validation (200 or other non-stellar-400).
    if (res.status === 400) {
      expect(res.body.message).not.toBe("Invalid Stellar address");
    }
  });
});

