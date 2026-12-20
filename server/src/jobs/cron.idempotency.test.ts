/**
 * cron.idempotency.test.ts
 *
 * Unit tests for the withdrawal idempotency key cleanup cron job (issue #828).
 *
 * Covers:
 *  - Parameterised cutoff deletion query is issued with the correct date.
 *  - Deleted row count is logged with severity info.
 *  - Retention window defaults to 30 days when the env var is absent.
 *  - Retention window is read from WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS.
 *  - Non-positive / non-integer env values fall back to 30 days.
 */

import pool from "../db";
import logger from "../utils/logger";
import {
  getIdempotencyKeyRetentionDays,
  purgeExpiredIdempotencyKeys,
  ONE_DAY_MS,
} from "./cron";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

jest.mock("../db", () => ({ __esModule: true, default: { query: jest.fn() } }));
jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockQuery = (pool as unknown as { query: jest.Mock }).query;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getIdempotencyKeyRetentionDays (issue #828)", () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns 30 when env var is not set", () => {
    process.env = { ...originalEnv };
    delete process.env["WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS"];
    expect(getIdempotencyKeyRetentionDays()).toBe(30);
  });

  it("returns the configured value when set to a valid positive integer", () => {
    process.env = { ...originalEnv, WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS: "60" };
    expect(getIdempotencyKeyRetentionDays()).toBe(60);
  });

  it("falls back to 30 for a zero value", () => {
    process.env = { ...originalEnv, WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS: "0" };
    expect(getIdempotencyKeyRetentionDays()).toBe(30);
  });

  it("falls back to 30 for a negative value", () => {
    process.env = { ...originalEnv, WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS: "-7" };
    expect(getIdempotencyKeyRetentionDays()).toBe(30);
  });

  it("falls back to 30 for a non-numeric value", () => {
    process.env = { ...originalEnv, WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS: "not-a-number" };
    expect(getIdempotencyKeyRetentionDays()).toBe(30);
  });
});

describe("purgeExpiredIdempotencyKeys (issue #828)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env["WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS"];
    mockQuery.mockResolvedValue({ rowCount: 0, rows: [] });
  });

  it("issues a parameterised DELETE with a cutoff date 30 days in the past by default", async () => {
    const before = Date.now();
    await purgeExpiredIdempotencyKeys();
    const after = Date.now();

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0] as [string, [Date]];

    expect(sql.trim()).toMatch(/^DELETE FROM withdrawal_idempotency_keys WHERE created_at < \$1/i);

    const cutoff = params[0] as Date;
    expect(cutoff).toBeInstanceOf(Date);

    // Cutoff should be approximately 30 days ago.
    const thirtyDaysMs = 30 * ONE_DAY_MS;
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - thirtyDaysMs - 1000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - thirtyDaysMs + 1000);
  });

  it("uses the configured retention window when env var is set", async () => {
    process.env["WITHDRAWAL_IDEMPOTENCY_KEY_RETENTION_DAYS"] = "7";
    const before = Date.now();
    await purgeExpiredIdempotencyKeys();
    const after = Date.now();

    const [, params] = mockQuery.mock.calls[0] as [string, [Date]];
    const cutoff = (params[0] as Date).getTime();
    const sevenDaysMs = 7 * ONE_DAY_MS;

    expect(cutoff).toBeGreaterThanOrEqual(before - sevenDaysMs - 1000);
    expect(cutoff).toBeLessThanOrEqual(after - sevenDaysMs + 1000);
  });

  it("logs the number of deleted rows and the cutoff timestamp", async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 42, rows: [] });

    await purgeExpiredIdempotencyKeys();

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ deleted: 42, retentionDays: 30 }),
      "[cron] Idempotency key cleanup completed"
    );
  });

  it("logs 0 deleted rows when no keys are expired", async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

    await purgeExpiredIdempotencyKeys();

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ deleted: 0 }),
      "[cron] Idempotency key cleanup completed"
    );
  });

  it("returns the deleted row count", async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 15, rows: [] });
    const result = await purgeExpiredIdempotencyKeys();
    expect(result).toBe(15);
  });
});
