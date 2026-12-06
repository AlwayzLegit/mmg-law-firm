import { describe, expect, it } from "vitest";

import { BETTER_AUTH_COOKIE_PREFIX, SUPABASE_COOKIE_PREFIX, hasAdminSessionCookie } from "./session-cookies";

// Audit MMG-M12: the page store must step aside for a signed-in admin on either sign-in.
describe("hasAdminSessionCookie", () => {
  it("knows the Supabase session cookie, whole or in chunks", () => {
    expect(hasAdminSessionCookie("sb-bpsf-auth-token=abc")).toBe(true);
    expect(hasAdminSessionCookie("_ga=GA1.1; sb-bpsf-auth-token.0=abc; sb-bpsf-auth-token.1=def")).toBe(true);
  });

  it("knows the Better Auth session cookie, plain and with the secure prefix", () => {
    expect(hasAdminSessionCookie("mmg.session_token=abc")).toBe(true);
    expect(hasAdminSessionCookie("theme=dark; __Secure-mmg.session_token=abc")).toBe(true);
    expect(hasAdminSessionCookie("__Secure-mmg.session_data=abc")).toBe(true);
    expect(hasAdminSessionCookie("__Host-mmg.session_token=abc")).toBe(true);
  });

  it("leaves visitors alone", () => {
    expect(hasAdminSessionCookie(null)).toBe(false);
    expect(hasAdminSessionCookie("")).toBe(false);
    expect(hasAdminSessionCookie("_ga=GA1.1; theme=dark")).toBe(false);
    // A value or a longer name that only contains the prefix is not a session cookie.
    expect(hasAdminSessionCookie("ref=sb-campaign")).toBe(false);
    expect(hasAdminSessionCookie("mmgx=1; mmg_seen=1; notmmg.session_token=1; dsb-x=1")).toBe(false);
  });

  it("the prefixes are the ones the two sign-ins set", () => {
    expect(SUPABASE_COOKIE_PREFIX).toBe("sb-");
    expect(BETTER_AUTH_COOKIE_PREFIX).toBe("mmg");
  });
});
