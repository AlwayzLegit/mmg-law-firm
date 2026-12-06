/**
 * The names of the admin session cookies, in one place (audit MMG-M12).
 *
 * No imports on purpose: the front Worker (cloudflare/front.ts) bundles this
 * through src/lib/cloudflare/page-cache.ts and must stay small.
 *
 * - Supabase Auth: `sb-<project>-auth-token` (and its `.0`, `.1` chunks).
 * - Better Auth: `<prefix>.session_token` and friends; over https the browser
 *   holds them as `__Secure-<prefix>.…` (useSecureCookies in ./better.ts).
 */
export const SUPABASE_COOKIE_PREFIX = "sb-";
export const BETTER_AUTH_COOKIE_PREFIX = "mmg";

const SESSION_COOKIE = new RegExp(
  `(?:^|;\\s*)(?:${SUPABASE_COOKIE_PREFIX}|(?:__Secure-|__Host-)?${BETTER_AUTH_COOKIE_PREFIX}\\.)[^=;]*=`,
);

/** Does this Cookie header carry an admin session cookie of either sign-in? */
export function hasAdminSessionCookie(cookieHeader: string | null | undefined): boolean {
  return SESSION_COOKIE.test(cookieHeader ?? "");
}
