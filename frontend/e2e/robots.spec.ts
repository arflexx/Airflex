import { expect, test } from "@playwright/test";

/**
 * SEO & robots.txt verification (Issues #369, #781).
 *
 * Verifies that the /robots.txt response matches the expected configuration,
 * explicitly disallowing sensitive/private routes while allowing public pages.
 */
const PRIVATE_ROUTES = ["/admin", "/api", "/wallet", "/kyc", "/profile", "/auth"];

test.describe("robots.txt", () => {
  test("serves robots.txt with correct allow and disallow directives", async ({ request }) => {
    const response = await request.get("/robots.txt");
    expect(response.ok()).toBe(true);

    const body = await response.text();

    // Verify User-Agent
    expect(body).toContain("User-Agent: *");

    // Verify allowed routes
    expect(body).toMatch(/^Allow:\s+\/$/m);
    expect(body).toMatch(/^Allow:\s+\/trades$/m);
    expect(body).toMatch(/^Allow:\s+\/sell$/m);

    // Every private route, including /admin, is disallowed for all user
    // agents, both as an exact path and for anything beneath it. Anchor each
    // assertion to a full directive so /admin/ cannot satisfy the /admin check.
    for (const route of PRIVATE_ROUTES) {
      expect(body).toMatch(new RegExp(`^Disallow:\\s+${route}$`, "m"));
      expect(body).toMatch(new RegExp(`^Disallow:\\s+${route}/$`, "m"));
    }

    // Admin must never be explicitly allowed.
    expect(body).not.toMatch(/^Allow:\s+\/admin/m);

    // Verify sitemap reference
    expect(body).toMatch(/Sitemap:\s+https?:\/\/.+\/sitemap\.xml/);
  });
});
