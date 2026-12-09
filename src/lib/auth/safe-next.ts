/**
 * Where to send an admin after sign-in or after a one-time link: a path on
 * this site, or the fallback (audit MMG-L3).
 *
 * The old test allowed any value starting with "/" but not "//". A value such
 * as "/\example.com" passed, and the URL parser reads the backslash as a slash,
 * which gives another host. Tabs and line breaks are dropped by the parser in
 * the same way ("/\t/example.com"). So a value with a backslash or any control
 * character is refused, and the value must still resolve to this site's origin.
 */
const BASE = "https://same-origin.invalid";

export function safeNextPath(
  next: string | null | undefined,
  fallback = "/admin",
): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")) return fallback;
  for (let i = 0; i < next.length; i++) {
    const c = next.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x5c /* backslash */) return fallback;
  }
  try {
    if (new URL(next, BASE).origin !== BASE) return fallback;
  } catch {
    return fallback;
  }
  return next;
}
