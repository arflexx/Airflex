/**
 * index.test.ts
 *
 * Integration-level tests for the root Express application.
 * Uses supertest to make requests without starting a real network listener.
 *
 * NOTE: The app validates required env vars at module load, so we shim them
 * before importing the app.
 */

// Shim required env vars before loading the app module
process.env["JWT_SECRET"] = "test-secret-at-least-32-chars-long!";
process.env["DATABASE_URL"] = "postgresql://test:test@localhost/test";
process.env["ESCROW_CONTRACT_ADDRESS"] = "CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP";
process.env["ENCRYPTION_KEY"] = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
process.env["STELLAR_SERVER_SECRET"] = "SAIXYZSSAQUEJO3Z3LUQ4PM3VVDK3DIO55V76ORFO6HH2VULC43AFHZX";
process.env["PAYSTACK_SECRET_KEY"] = "sk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
process.env["TERMII_API_KEY"] = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

import request from "supertest";
import app from "./index";
import * as pool from "./db/pool";
import logger from "./utils/logger";

describe("GET /health", () => {
  // No database in unit tests: stub the SELECT 1 probe.
  beforeEach(() => {
    jest.spyOn(pool, "query").mockResolvedValue({ rows: [] } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it("reports db and uptime, and returns 503 when the database is down", async () => {
    const ok = await request(app).get("/health");
    expect(ok.body).toMatchObject({ db: "ok", redis: "disabled" });
    expect(typeof ok.body.uptime).toBe("number");

    jest.spyOn(pool, "query").mockRejectedValue(new Error("ECONNREFUSED"));
    const down = await request(app).get("/health");
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ status: "error", db: "error" });
  });

  it("returns 200 with status ok", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("includes a version field equal to '1.0.0'", async () => {
    const res = await request(app).get("/health");
    expect(res.body.version).toBe("1.0.0");
  });

  it("includes a timestamp ISO string", async () => {
    const res = await request(app).get("/health");
    expect(typeof res.body.timestamp).toBe("string");
    expect(() => new Date(res.body.timestamp)).not.toThrow();
  });

  it("includes the X-API-Version: 1 response header", async () => {
    const res = await request(app).get("/health");
    expect(res.headers["x-api-version"]).toBe("1");
  });
});

describe("startup timing", () => {
  it("emits a server_startup_ms log entry after routes are registered", () => {
    // isolateModules gives the re-required app its own logger instance, so
    // the spy has to be attached to that instance, not the one imported above.
    let infoSpy!: jest.SpyInstance;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const isolatedLogger = require("./utils/logger").default as typeof logger;
      infoSpy = jest.spyOn(isolatedLogger, "info");
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require("./index");
    });
    const startupCall = infoSpy.mock.calls.find(
      (call) =>
        typeof call[0] === "object" &&
        call[0] !== null &&
        "server_startup_ms" in (call[0] as Record<string, unknown>)
    );
    expect(startupCall).toBeDefined();
    expect(typeof (startupCall?.[0] as Record<string, unknown>)["server_startup_ms"]).toBe(
      "number"
    );
    infoSpy.mockRestore();
  });
});

describe("body size limit", () => {
  it("returns 413 when JSON body exceeds 1 MB (default limit)", async () => {
    // Default MAX_BODY_SIZE is 1mb; a payload just over 1 MB must be rejected.
    const largeBody = { data: "x".repeat(1_048_577) };
    const res = await request(app).post("/api/v1/auth/request-otp").send(largeBody);
    expect(res.status).toBe(413);
  });

  it("accepts a body under 1 MB", async () => {
    const smallBody = { phoneNumber: "+2348012345678" };
    const res = await request(app).post("/api/v1/auth/request-otp").send(smallBody);
    // Must reach the route handler — the OTP route may 422/400 for validation,
    // but it must not be 413.
    expect(res.status).not.toBe(413);
  });

  it("honours MAX_BODY_SIZE env var", async () => {
    // With MAX_BODY_SIZE=100b a 200-byte body must return 413.
    let customApp: unknown;
    jest.isolateModules(() => {
      process.env["MAX_BODY_SIZE"] = "100b";
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      customApp = (require("./index") as { default: unknown }).default;
    });
    delete process.env["MAX_BODY_SIZE"];
    const body = { data: "x".repeat(200) };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await request(customApp as any).post("/api/v1/auth/request-otp").send(body);
    expect(res.status).toBe(413);
  });
});
