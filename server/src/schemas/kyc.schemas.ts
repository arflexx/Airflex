import { z } from "zod";

/**
 * Zod validation for the multipart fields accepted by
 * POST /api/kyc/submit (issue #848).
 *
 * Busboy delivers every form field as a string, so every field below is
 * validated as a string — including the two dates, which are checked as
 * strict `YYYY-MM-DD` calendar dates rather than parsed loosely with
 * `new Date()` (which silently rolls impossible dates such as
 * 2026-02-30 forward instead of rejecting them).
 *
 * Error messages match the strings the route has always returned, so the
 * app, e2e specs and the public docs page keep working unchanged.
 */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True when `value` is a `YYYY-MM-DD` string naming a real calendar day. */
export function isValidCalendarDateString(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [yearPart, monthPart, dayPart] = value.split("-");
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  // Date.UTC rolls impossible dates forward (2026-02-30 → March 2), so a
  // round-trip comparison is enough to reject them.
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** UTC-midnight timestamp for the day `ts` falls in. */
function startOfUtcDay(ts: number): number {
  const date = new Date(ts);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * How far ahead a document expiry date may lie, in years. Nigerian passports
 * and NIN slips run 5–10 years, so anything beyond this horizon is a typo
 * (e.g. 22031-01-01) rather than a real expiry.
 */
export function getKycExpiryMaxYears(): number {
  const parsed = Number.parseInt(process.env["KYC_EXPIRY_MAX_YEARS"] ?? "15", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 15;
}

export const kycSubmissionSchema = z.object({
  legalName: z
    .string({
      required_error: "Full legal name must contain at least two words.",
      invalid_type_error: "Full legal name must contain at least two words.",
    })
    .trim()
    .min(1, "Full legal name must contain at least two words.")
    .refine(
      (name) => name.split(/\s+/).filter(Boolean).length >= 2,
      "Full legal name must contain at least two words."
    )
    // Store one space between names so "Ada   Okonkwo" and "Ada Okonkwo"
    // are the same legal name.
    .transform((name) => name.replace(/\s+/g, " ")),

  dateOfBirth: z
    .string({
      required_error: "Date of birth is required.",
      invalid_type_error: "Date of birth is required.",
    })
    .trim()
    .min(1, "Date of birth is required.")
    .refine(
      (value) => isValidCalendarDateString(value),
      "Enter a valid date of birth."
    )
    .refine((value) => Date.parse(`${value}T00:00:00Z`) < startOfUtcDay(Date.now()), "Enter a valid date of birth."),

  nin: z
    .string({
      required_error: "NIN must be exactly 11 digits.",
      invalid_type_error: "NIN must be exactly 11 digits.",
    })
    .trim()
    .regex(/^\d{11}$/, "NIN must be exactly 11 digits."),

  /**
   * Expiry date printed on the submitted identity document. It is required:
   * the expiry-notification job (jobs/kycExpiry.ts) reads
   * `users.kyc_document_expiry`, and that column can only be populated at
   * submission time. Already-expired documents are refused outright — the
   * renewal flow only starts once the user uploads a current document.
   */
  documentExpiry: z
    .string({
      required_error: "Document expiry date is required.",
      invalid_type_error: "Document expiry date is required.",
    })
    .trim()
    .min(1, "Document expiry date is required.")
    .refine((value) => isValidCalendarDateString(value), "Enter a valid document expiry date (YYYY-MM-DD).")
    .refine((value) => Date.parse(`${value}T00:00:00Z`) > startOfUtcDay(Date.now()), "Your document has expired. Renew it and submit the current document.")
    .refine((value) => {
      const horizon = startOfUtcDay(Date.now()) + getKycExpiryMaxYears() * 365 * 24 * 60 * 60 * 1000;
      return Date.parse(`${value}T00:00:00Z`) <= horizon;
    }, "Document expiry date is too far in the future."),
});

export type KycSubmissionInput = z.infer<typeof kycSubmissionSchema>;

/**
 * Returns the first user-facing message for a failed parse, mirroring the
 * route's historical behaviour of reporting exactly one validation error.
 */
export function firstKycSubmissionIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Invalid KYC submission.";
}
