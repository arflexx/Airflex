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

const mockStorage = {
  upload: jest.fn().mockResolvedValue(undefined),
  delete: jest.fn().mockResolvedValue(undefined),
};
jest.mock("../storage", () => ({
  __esModule: true,
  getStorageProvider: () => mockStorage,
  MAX_FILE_BYTES: 5 * 1024 * 1024,
  ALLOWED_MIME: new Set(["image/jpeg", "image/png", "application/pdf"]),
}));

jest.mock("../middleware/rateLimitKyc", () => ({
  __esModule: true,
  rateLimitKyc: (_req: unknown, _res: unknown, next: (err?: unknown) => void) => next(),
}));

import kycRouter from "./kyc";

const app = express();
app.use("/api/kyc", kycRouter);

const userId = "00000000-0000-4000-8000-000000000123";
const token = jwt.sign({ sub: userId, role: "user", tokenVersion: 1 }, JWT_SECRET, {
  issuer: "airflex-server",
  audience: "airflex-client",
  expiresIn: "1h",
});

/** Every pool.query call the route makes, in order. */
let queries: Array<{ text: string; params?: unknown[] }> = [];
/** kyc_status returned by the route's `SELECT ... FROM users` lookup. */
let kycStatus: string;

beforeEach(() => {
  queries = [];
  kycStatus = "unverified";
  mockQuery.mockReset();
  mockStorage.upload.mockClear();
  mockStorage.delete.mockClear();

  mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
    queries.push({ text, params });
    if (text.includes("token_version")) {
      return { rows: [{ token_version: 1 }] };
    }
    if (text.includes("SELECT kyc_status, kyc_document_path")) {
      return { rows: [{ kyc_status: kycStatus, kyc_document_path: null }] };
    }
    if (text.includes("UPDATE users")) {
      return { rows: [] };
    }
    return { rows: [] };
  });
});

function postSubmission(fields: Record<string, string>, withDocument = true) {
  const req = request(app)
    .post("/api/kyc/submit")
    .set("Authorization", `Bearer ${token}`);

  for (const [name, value] of Object.entries(fields)) {
    req.field(name, value);
  }
  if (withDocument) {
    req.attach("document", Buffer.from("fake-png-bytes"), {
      filename: "document.png",
      contentType: "image/png",
    });
  }
  return req;
}

const validFields = {
  legalName: "Ada Okonkwo",
  dateOfBirth: "1990-01-01",
  nin: "12345678901",
};

/** `YYYY-MM-DD` expiry `days` from today (UTC). */
function expiryFromToday(days: number): string {
  const now = new Date();
  const ts = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + days * 86_400_000;
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

describe("POST /api/kyc/submit — document expiry validation (issue #848)", () => {
  it("persists the validated expiry date to users.kyc_document_expiry", async () => {
    const documentExpiry = expiryFromToday(400);

    const res = await postSubmission({ ...validFields, documentExpiry });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      message: "KYC submitted successfully. Pending admin review.",
      kycStatus: "pending",
    });

    const update = queries.find((q) => q.text.includes("UPDATE users"));
    expect(update).toBeDefined();
    expect(update!.text).toContain("kyc_document_expiry = $5");
    expect(update!.params).toEqual([
      "Ada Okonkwo",
      "1990-01-01",
      "12345678901",
      expect.stringMatching(/^kyc\/\d{4}\/\d{2}\/[0-9a-f-]+\.png$/),
      documentExpiry,
      userId,
    ]);
  });

  it("refuses an already-expired document with 422 and cleans up the upload", async () => {
    const res = await postSubmission({
      ...validFields,
      documentExpiry: expiryFromToday(-3),
    });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe(
      "Your document has expired. Renew it and submit the current document."
    );
    expect(queries.some((q) => q.text.includes("UPDATE users"))).toBe(false);
    expect(mockStorage.upload).toHaveBeenCalledTimes(1);
    expect(mockStorage.delete).toHaveBeenCalledTimes(1);
    expect(mockStorage.delete).toHaveBeenCalledWith(expect.stringMatching(/^kyc\//));
  });

  it("refuses a submission with no expiry date", async () => {
    const res = await postSubmission(validFields);

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Document expiry date is required.");
    expect(queries.some((q) => q.text.includes("UPDATE users"))).toBe(false);
  });

  it("refuses a malformed expiry date", async () => {
    const res = await postSubmission({ ...validFields, documentExpiry: "31/12/2030" });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Enter a valid document expiry date (YYYY-MM-DD).");
  });

  it("still requires the document photo itself", async () => {
    const res = await postSubmission(
      { ...validFields, documentExpiry: expiryFromToday(120) },
      false
    );

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Document photo is required.");
  });

  it("keeps refusing submissions that are already pending review", async () => {
    kycStatus = "pending";

    const res = await postSubmission({ ...validFields, documentExpiry: expiryFromToday(120) });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("KYC submission is already pending review.");
    expect(queries.some((q) => q.text.includes("UPDATE users"))).toBe(false);
    expect(mockStorage.delete).toHaveBeenCalledWith(expect.stringMatching(/^kyc\//));
  });
});
