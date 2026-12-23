import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import createIntlMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";
import { buildContentSecurityPolicy, reportingEndpoints, STATIC_SECURITY_HEADERS } from "./lib/csp";



/**
 * Routes that require a valid session. Matched against the locale-stripped
 * pathname, so `/yo/wallet` is protected exactly like `/wallet`.
 *
 * `/trades` covers the detail route `/trades/[id]` (Issue #340).
 */
const PROTECTED_PREFIXES = [
  "/wallet",
  "/sell",
  "/profile",
  "/admin",
  "/onboarding",
  "/kyc",
  "/trades",
] as const;

/**
 * Routes that are always reachable without a session. Listed explicitly so a
 * new protected prefix can never accidentally swallow the sign-up flow and
 * lock every visitor out.
 *
 * Checked before PROTECTED_PREFIXES, so a public prefix always wins.
 */
const PUBLIC_PREFIXES = ["/", "/auth", "/docs"] as const;

const intlMiddleware = createIntlMiddleware(routing);

// JWT verification helper (simplified - in production use proper JWT library)
function verifyJWT(token: string): { valid: boolean; payload?: any } {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return { valid: false };

    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf-8")
    );

    if (payload.exp && payload.exp < Date.now() / 1000) {
      return { valid: false };
    }

    return { valid: true, payload };
  } catch {
    return { valid: false };
  }
}

/** Strips any locale prefix (e.g. `/yo/wallet` or `/en/wallet` → `/wallet`). */
function stripLocalePrefix(pathname: string): string {
  const pattern = new RegExp(
    `^/(${routing.locales.join("|")})(?=/|$)`
  );
  return pathname.replace(pattern, "") || "/";
}

/** True when `pathname` equals `prefix` or sits underneath it. */
function matchesPrefix(pathname: string, prefix: string): boolean {
  if (prefix === "/") return pathname === "/";
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function middleware(request: NextRequest) {
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = btoa(String.fromCharCode(...nonceBytes));
  const csp = buildContentSecurityPolicy(nonce);
  const reportingEndpointsValue = reportingEndpoints();
  const secureHeaders = (response: NextResponse) => {
    response.headers.set("Content-Security-Policy", csp);
    response.headers.set("Reporting-Endpoints", reportingEndpointsValue);
    for (const header of STATIC_SECURITY_HEADERS) {
      response.headers.set(header.key, header.value);
    }
    return response;
  };
  const { pathname } = request.nextUrl;

  const unprefixed = stripLocalePrefix(pathname);
  const isPublic = PUBLIC_PREFIXES.some((prefix) =>
    matchesPrefix(unprefixed, prefix)
  );
  const isProtected =
    !isPublic &&
    PROTECTED_PREFIXES.some((prefix) => matchesPrefix(unprefixed, prefix));

  if (isProtected) {
    const authCookie = request.cookies.get("Authorization")?.value;
    const sessionCookie = request.cookies.get("session")?.value;
    const token = authCookie || sessionCookie;
    const verified = token ? verifyJWT(token) : { valid: false as const };

    if (!verified.valid) {
      const redirectUrl = new URL("/auth/signup", request.url);
      // `returnTo` carries the locale-prefixed path so the post-signup bounce
      // lands the user back on the page in the language they were reading.
      redirectUrl.searchParams.set("returnTo", pathname);
      return secureHeaders(NextResponse.redirect(redirectUrl));
    }

    const payload = verified.payload!;

    if (unprefixed.startsWith("/admin") && payload.role !== "admin") {
      return secureHeaders(NextResponse.redirect(new URL("/", request.url)));
    }
  }

  // Next.js reads the nonce from the *request* CSP header when rendering and
  // stamps it on its own inline bootstrap scripts; without this the enforced
  // policy would block hydration. next-intl copies request.headers into the
  // request it forwards (NextResponse.next/rewrite({ request: { headers } })),
  // so setting them here is enough. x-nonce is for any app code that needs it.
  request.headers.set("Content-Security-Policy", csp);
  request.headers.set("x-nonce", nonce);

  // Handle locale detection, prefixing, redirects, and cookie sync.
  const response = intlMiddleware(request);

  // Since pages live directly under app/ (no [locale] directory), strip any
  // internal locale rewrite so Next.js routes to the real app/ file structure.
  const rewriteHeader = response.headers.get("x-middleware-rewrite");
  if (rewriteHeader) {
    try {
      const rewriteUrl = new URL(rewriteHeader);
      const rewriteUnprefixed = stripLocalePrefix(rewriteUrl.pathname);
      if (rewriteUnprefixed === request.nextUrl.pathname) {
        response.headers.delete("x-middleware-rewrite");
        response.headers.set("x-middleware-next", "1");
      } else {
        rewriteUrl.pathname = rewriteUnprefixed;
        response.headers.set("x-middleware-rewrite", rewriteUrl.toString());
      }
    } catch {
      // Ignore URL parse error
    }
  } else if (response.headers.get("x-middleware-next")) {
    // next-intl 4 passes an already-prefixed path (e.g. /yo/wallet) straight
    // through without a rewrite. There is no app/[locale] segment, so without
    // this rewrite to the unprefixed route every non-English URL was a 404.
    const unprefixedPath = stripLocalePrefix(request.nextUrl.pathname);
    if (unprefixedPath !== request.nextUrl.pathname) {
      const rewriteUrl = request.nextUrl.clone();
      rewriteUrl.pathname = unprefixedPath;
      response.headers.delete("x-middleware-next");
      response.headers.set("x-middleware-rewrite", rewriteUrl.toString());
    }
  }

  return secureHeaders(response);
}

export const config = {
  matcher: ["/((?!api|_next|.*\\..*).*)"],
};
