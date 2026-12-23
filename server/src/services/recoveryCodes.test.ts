/**
 * recoveryCodes.test.ts
 *
 * Unit tests for the pure helpers in recoveryCodes.ts (issue #108). Database
 * round-trips are not exercised here — they need a live PostgreSQL instance.
 */

// The module imports the shared pool, which validates DATABASE_URL at load.
process.env["DATABASE_URL"] = "postgresql://test:test@localhost/test";

import bcrypt from "bcryptjs";
import {
  RECOVERY_CODE_LENGTH,
  generateRecoveryCode,
  hashRecoveryCode,
  recoveryCodeSha256,
} from "./recoveryCodes";

describe("generateRecoveryCode", () => {
  it("returns a 16-character code", () => {
    expect(generateRecoveryCode()).toHaveLength(RECOVERY_CODE_LENGTH);
  });

  it("uses only unambiguous alphanumeric characters", () => {
    // Alphabet excludes 0, O, 1, I, L — confusable characters that are hard
    // to transcribe from a paper backup.
    for (let i = 0; i < 50; i++) {
      const code = generateRecoveryCode();
      expect(code).toMatch(/^[A-Z2-9]+$/);
      expect(code).not.toMatch(/[01ILO]/);
    }
  });

  it("produces distinct codes across calls", () => {
    const codes = new Set(Array.from({ length: 100 }, () => generateRecoveryCode()));
    expect(codes.size).toBe(100);
  });
});

describe("recoveryCodeSha256", () => {
  it("is deterministic", () => {
    const code = generateRecoveryCode();
    expect(recoveryCodeSha256(code)).toBe(recoveryCodeSha256(code));
  });

  it("produces a 64-char hex digest (CHAR(64) column shape)", () => {
    expect(recoveryCodeSha256("ABC23456789ABCDE")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs for different codes", () => {
    expect(recoveryCodeSha256("ABC23456789ABCDE")).not.toBe(
      recoveryCodeSha256("ABC23456789ABCDF")
    );
  });
});

describe("hashRecoveryCode", () => {
  it("round-trips with bcrypt compare", async () => {
    const code = generateRecoveryCode();
    const hash = await hashRecoveryCode(code);
    expect(hash).not.toBe(code);
    expect(await bcrypt.compare(code, hash)).toBe(true);
  });

  it("rejects a different code", async () => {
    const code = generateRecoveryCode();
    const hash = await hashRecoveryCode(code);
    expect(await bcrypt.compare(generateRecoveryCode(), hash)).toBe(false);
  });

  it("uses bcrypt cost factor 12", async () => {
    const code = generateRecoveryCode();
    const hash = await hashRecoveryCode(code);
    // bcrypt hashes start with $2a$, $2b$, or $2y$ followed by the cost factor
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
  });
});

// ---------------------------------------------------------------------------
// Issue #815 — redeemRecoveryCode: atomic deletion and replay rejection
// ---------------------------------------------------------------------------

describe("redeemRecoveryCode — atomic deletion (#815)", () => {
  /**
   * These tests verify the contract of redeemRecoveryCode without a live DB
   * by mocking pool.connect() and the returned client. The critical invariants:
   *
   *   1. On a successful redeem the code row is DELETEd (not UPDATE used_at).
   *   2. A second call with the same code (simulating replay) returns
   *      { ok: false, reason: "invalid" } because the row is gone.
   *   3. The DELETE and COMMIT happen in the same transaction.
   */

  const mockClient = {
    query: jest.fn(),
    release: jest.fn(),
  };

  jest.mock("../db", () => ({
    __esModule: true,
    default: {
      query: jest.fn(),
      connect: jest.fn().mockResolvedValue(mockClient),
    },
  }));

  // Import after mock is registered.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { redeemRecoveryCode: redeem } = require("./recoveryCodes") as typeof import("./recoveryCodes");
  // Pull in bcrypt for hash generation.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const bcryptLib = require("bcryptjs") as typeof import("bcryptjs");

  beforeEach(() => {
    mockClient.query.mockReset();
    mockClient.release.mockReset();
  });

  it("deletes the row (not UPDATE used_at) on a successful redemption", async () => {
    const code = "ABCDEFGHJKMNPQRS";
    const hash = await bcryptLib.hash(code, 4); // low cost for test speed
    const rowId = "rc-id-001";
    const userId = "user-id-001";

    // BEGIN
    mockClient.query.mockResolvedValueOnce({});
    // SELECT … FOR UPDATE → returns the matching row
    mockClient.query.mockResolvedValueOnce({
      rows: [{ id: rowId, user_id: userId, code_hash: hash }],
    });
    // DELETE → success
    mockClient.query.mockResolvedValueOnce({ rowCount: 1 });
    // COMMIT
    mockClient.query.mockResolvedValueOnce({});

    const result = await redeem(code);

    expect(result).toEqual({ ok: true, userId });

    // Verify the DELETE was called (not UPDATE used_at)
    const deleteCalls = mockClient.query.mock.calls.filter(
      ([sql]: [string]) => typeof sql === "string" && /DELETE/i.test(sql)
    );
    expect(deleteCalls.length).toBeGreaterThanOrEqual(1);
    expect(deleteCalls[0][0]).toMatch(/DELETE FROM recovery_codes WHERE id/i);

    const updateCalls = mockClient.query.mock.calls.filter(
      ([sql]: [string]) => typeof sql === "string" && /UPDATE recovery_codes/i.test(sql)
    );
    expect(updateCalls.length).toBe(0);
  });

  it("returns invalid when no row is found (simulates replay after deletion)", async () => {
    // BEGIN
    mockClient.query.mockResolvedValueOnce({});
    // SELECT … FOR UPDATE → no row (deleted by a prior redemption)
    mockClient.query.mockResolvedValueOnce({ rows: [] });
    // ROLLBACK
    mockClient.query.mockResolvedValueOnce({});

    const result = await redeem("ANYCODEVALUE1234");

    expect(result).toEqual({ ok: false, reason: "invalid" });
  });

  it("returns invalid when hash does not match", async () => {
    const hash = await bcryptLib.hash("CORRECTPASSWD567", 4);

    // BEGIN
    mockClient.query.mockResolvedValueOnce({});
    // SELECT … FOR UPDATE → row with a different code's hash
    mockClient.query.mockResolvedValueOnce({
      rows: [{ id: "rc-id-002", user_id: "user-id-002", code_hash: hash }],
    });
    // ROLLBACK
    mockClient.query.mockResolvedValueOnce({});

    const result = await redeem("WRONGPASSWORD890");

    expect(result).toEqual({ ok: false, reason: "invalid" });

    // No DELETE should have been issued
    const deleteCalls = mockClient.query.mock.calls.filter(
      ([sql]: [string]) => typeof sql === "string" && /DELETE/i.test(sql)
    );
    expect(deleteCalls.length).toBe(0);
  });

  it("releases the DB client even when an error is thrown", async () => {
    // BEGIN
    mockClient.query.mockResolvedValueOnce({});
    // SELECT throws
    mockClient.query.mockRejectedValueOnce(new Error("DB connection lost"));
    // ROLLBACK
    mockClient.query.mockResolvedValueOnce({});

    await expect(redeem("ANYCODEVALUE1234")).rejects.toThrow("DB connection lost");

    expect(mockClient.release).toHaveBeenCalled();
  });
});

