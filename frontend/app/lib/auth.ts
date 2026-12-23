/**
 * auth.ts — Client-side JWT storage utilities
 *
 * SECURITY NOTE: The JWT is stored in localStorage for simplicity in this
 * initial implementation. This exposes it to XSS attacks. For production:
 *   - Prefer httpOnly cookies set by the server (not accessible via JS).
 *   - If localStorage is required, pair it with a strict Content-Security-Policy
 *     (CSP) to mitigate XSS risk, and keep token TTLs short.
 *   - Never store the token in sessionStorage either — same XSS exposure.
 *
 * The token key is namespaced to avoid collisions with other apps on the
 * same origin.
 */

import { clearSessionKey } from "./stellarSession";
import { clearTheme } from "../../lib/storage";
import { clearApiCache } from "../../lib/apiCache";

const TOKEN_KEY = "airflex:token";

/**
 * Cookie mirror of the JWT, read by `middleware.ts` so unauthenticated
 * requests to protected routes are turned away at the edge instead of after
 * the page has already been server-rendered (Issue #340).
 *
 * This is deliberately *not* httpOnly: the same token already lives in
 * localStorage, so making the cookie script-invisible would buy nothing while
 * breaking sign-out. It is not a security boundary — every API route still
 * verifies the bearer token server-side. Its only job is to let the edge see
 * "there is a session" before rendering.
 */
const SESSION_COOKIE = "session";

/** Account roles recognised by the client. */
export type UserRole = "user" | "admin" | "super_admin";

/** True for roles allowed into the admin area (super_admin inherits admin, #539). */
export function isAdminRole(role: string | null | undefined): boolean {
  return role === "admin" || role === "super_admin";
}

/** Decodes a JWT payload segment (base64url) without verifying the signature. */
function readPayload(token: string): Record<string, unknown> | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== "object") return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Reads `exp` out of a JWT payload without verifying the signature. */
function readExpiry(token: string): number | null {
  const payload = readPayload(token);
  const exp = payload?.exp;
  return typeof exp === "number" ? exp : null;
}

/**
 * Reads the account `role` out of a JWT payload without verifying the
 * signature.
 *
 * This is a **rendering hint, not a security boundary**: the token is
 * readable and editable by whoever holds it, so every admin endpoint
 * re-checks the role server-side. Absent, malformed, or unrecognised
 * values are treated as non-admin (`null`).
 */
export function readRole(token: string | null | undefined): UserRole | null {
  if (!token) return null;
  const role = readPayload(token)?.role;
  return role === "admin" || role === "super_admin" || role === "user" ? role : null;
}

function writeSessionCookie(token: string): void {
  const exp = readExpiry(token);
  const maxAge = exp
    ? Math.max(0, Math.floor(exp - Date.now() / 1000))
    : 60 * 60 * 24; // fall back to a day for tokens without `exp`

  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
}

function clearSessionCookie(): void {
  document.cookie = `${SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

export interface StoredUser {
  id: string;
  phone: string;
  stellarPublicKey: string;
  /**
   * Account role, used to decide whether to render the admin dashboard
   * (Issue #23).
   *
   * Optional because tokens issued before this field existed do not carry it,
   * and absent is correctly treated as non-admin. This is a rendering hint
   * only - it lives in the browser and is editable by the holder, so the
   * server re-checks the role on every admin endpoint.
   */
  role?: "user" | "admin";
}

const USER_KEY = "airflex:user";

// ---------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------

/** Persist the JWT after successful OTP verification. */
export function saveToken(token: string): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(TOKEN_KEY, token);
  writeSessionCookie(token);
}

/** Retrieve the stored JWT, or null if not signed in. */
export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(TOKEN_KEY);
}

/**
 * Remove the JWT — call on sign-out.
 *
 * Also clears the persisted theme preference (issue #605) so the next
 * signed-out visitor on this device sees the system default rather than the
 * previous user's choice.
 */
export function clearToken(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  clearSessionCookie();
  clearTheme();
  clearApiCache();
}

/** True when a token is present (does not validate expiry client-side). */
export function isAuthenticated(): boolean {
  return getToken() !== null;
}

// ---------------------------------------------------------------------------
// User
// ---------------------------------------------------------------------------

/** Persist basic user info returned from /api/v1/auth/verify-otp. */
export function saveUser(user: StoredUser): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

/** Retrieve stored user info, or null. */
export function getUser(): StoredUser | null {
  if (typeof window === "undefined") return null;
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StoredUser;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Authorization header helper
// ---------------------------------------------------------------------------

/**
 * Returns the Authorization header value ready for use in fetch calls.
 *
 * @example
 * fetch("/api/v1/trades", { headers: { Authorization: bearerHeader() ?? "" } })
 */
export function bearerHeader(): string | null {
  const token = getToken();
  return token ? `Bearer ${token}` : null;
}
