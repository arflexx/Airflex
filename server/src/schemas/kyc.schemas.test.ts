import {
  kycSubmissionSchema,
  firstKycSubmissionIssue,
  getKycExpiryMaxYears,
  isValidCalendarDateString,
} from "./kyc.schemas";

/** `YYYY-MM-DD` string `days` from today (UTC). */
function utcDateFromToday(days: number): string {
  const now = new Date();
  const ts = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + days * 86_400_000;
  const d = new Date(ts);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function validSubmission() {
  return {
    legalName: "Ada Okonkwo",
    dateOfBirth: "1990-01-01",
    nin: "12345678901",
    documentExpiry: utcDateFromToday(365),
  };
}

function firstIssue(payload: unknown): string {
  const result = kycSubmissionSchema.safeParse(payload);
  if (result.success) {
    throw new Error("expected the submission to fail validation");
  }
  return firstKycSubmissionIssue(result.error);
}

describe("isValidCalendarDateString", () => {
  it("accepts real calendar dates in YYYY-MM-DD form", () => {
    expect(isValidCalendarDateString("2026-02-28")).toBe(true);
    expect(isValidCalendarDateString("2000-02-29")).toBe(true); // leap year
    expect(isValidCalendarDateString("1990-01-01")).toBe(true);
  });

  it("rejects impossible dates and non-ISO formats", () => {
    expect(isValidCalendarDateString("2026-02-30")).toBe(false); // rolled forward by Date.UTC
    expect(isValidCalendarDateString("2027-02-29")).toBe(false); // not a leap year
    expect(isValidCalendarDateString("1990-13-01")).toBe(false);
    expect(isValidCalendarDateString("1990-1-1")).toBe(false);
    expect(isValidCalendarDateString("01/01/1990")).toBe(false);
    expect(isValidCalendarDateString("1990-01-01T00:00:00Z")).toBe(false);
    expect(isValidCalendarDateString("")).toBe(false);
  });
});

describe("kycSubmissionSchema (issue #848)", () => {
  it("accepts a well-formed submission and normalises whitespace", () => {
    const result = kycSubmissionSchema.safeParse({
      ...validSubmission(),
      legalName: "  Ada   Okonkwo ",
      nin: " 12345678901 ",
      documentExpiry: ` ${utcDateFromToday(30)} `,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        legalName: "Ada Okonkwo",
        dateOfBirth: "1990-01-01",
        nin: "12345678901",
        documentExpiry: utcDateFromToday(30),
      });
    }
  });

  it("requires a document expiry date", () => {
    const withoutExpiry: Record<string, unknown> = { ...validSubmission() };
    delete withoutExpiry["documentExpiry"];

    expect(firstIssue(withoutExpiry)).toBe("Document expiry date is required.");
    expect(firstIssue({ ...validSubmission(), documentExpiry: "   " })).toBe(
      "Document expiry date is required."
    );
  });

  it("rejects malformed and impossible expiry dates", () => {
    expect(firstIssue({ ...validSubmission(), documentExpiry: "tomorrow" })).toBe(
      "Enter a valid document expiry date (YYYY-MM-DD)."
    );
    expect(firstIssue({ ...validSubmission(), documentExpiry: "2030-02-31" })).toBe(
      "Enter a valid document expiry date (YYYY-MM-DD)."
    );
    expect(firstIssue({ ...validSubmission(), documentExpiry: "2030-13-01" })).toBe(
      "Enter a valid document expiry date (YYYY-MM-DD)."
    );
  });

  it("rejects an already-expired document, including one lapsing today", () => {
    expect(firstIssue({ ...validSubmission(), documentExpiry: utcDateFromToday(-1) })).toBe(
      "Your document has expired. Renew it and submit the current document."
    );
    expect(firstIssue({ ...validSubmission(), documentExpiry: utcDateFromToday(0) })).toBe(
      "Your document has expired. Renew it and submit the current document."
    );
  });

  it("accepts a document expiring tomorrow", () => {
    const result = kycSubmissionSchema.safeParse({
      ...validSubmission(),
      documentExpiry: utcDateFromToday(1),
    });
    expect(result.success).toBe(true);
  });

  it("rejects an implausibly distant expiry date", () => {
    const farFuture = new Date();
    farFuture.setUTCFullYear(farFuture.getUTCFullYear() + getKycExpiryMaxYears() + 2);
    const value = `${farFuture.getUTCFullYear()}-06-30`;

    expect(firstIssue({ ...validSubmission(), documentExpiry: value })).toBe(
      "Document expiry date is too far in the future."
    );
    expect(firstIssue({ ...validSubmission(), documentExpiry: "9999-12-31" })).toBe(
      "Document expiry date is too far in the future."
    );
  });

  it("honours the KYC_EXPIRY_MAX_YEARS override", () => {
    process.env["KYC_EXPIRY_MAX_YEARS"] = "1";
    try {
      expect(getKycExpiryMaxYears()).toBe(1);

      const twoYearsOut = new Date();
      twoYearsOut.setUTCFullYear(twoYearsOut.getUTCFullYear() + 2);
      const value = `${twoYearsOut.getUTCFullYear()}-06-30`;
      expect(firstIssue({ ...validSubmission(), documentExpiry: value })).toBe(
        "Document expiry date is too far in the future."
      );

      // An expiry within the tightened horizon still passes.
      const result = kycSubmissionSchema.safeParse({
        ...validSubmission(),
        documentExpiry: utcDateFromToday(300),
      });
      expect(result.success).toBe(true);
    } finally {
      delete process.env["KYC_EXPIRY_MAX_YEARS"];
    }
  });

  it("keeps the historical legal-name, DOB and NIN error messages", () => {
    expect(firstIssue({ ...validSubmission(), legalName: "Ada" })).toBe(
      "Full legal name must contain at least two words."
    );
    expect(firstIssue({ ...validSubmission(), legalName: "   " })).toBe(
      "Full legal name must contain at least two words."
    );
    expect(firstIssue({ ...validSubmission(), dateOfBirth: undefined })).toBe(
      "Date of birth is required."
    );
    expect(firstIssue({ ...validSubmission(), dateOfBirth: "2060-01-01" })).toBe(
      "Enter a valid date of birth."
    );
    expect(firstIssue({ ...validSubmission(), dateOfBirth: "1990-02-31" })).toBe(
      "Enter a valid date of birth."
    );
    expect(firstIssue({ ...validSubmission(), nin: "1234567890" })).toBe(
      "NIN must be exactly 11 digits."
    );
    expect(firstIssue({ ...validSubmission(), nin: "1234567890a" })).toBe(
      "NIN must be exactly 11 digits."
    );
  });
});
