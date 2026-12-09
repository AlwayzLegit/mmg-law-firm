/**
 * Pure helpers for the public lead intake route. Kept free of request/DB
 * objects so the security-sensitive logic — IP parsing, HTML escaping, and
 * server-side spam detection — is unit-testable in isolation.
 */

import { clientIpFrom } from "@/lib/client-ip";

/**
 * Resolve a client IP from proxy headers through the shared helper
 * (src/lib/client-ip.ts, MMG-21): `cf-connecting-ip` first, then the LAST hop
 * of `x-forwarded-for` (the first hop is whatever the client sent), then
 * `x-real-ip`. Returns "unknown" for anything missing or that doesn't look
 * like an IP. The result is the rate limit key and the stored consent_ip.
 */
export function parseClientIp(
  forwardedFor: string | null,
  realIp: string | null,
  cfConnectingIp: string | null = null,
): string {
  return clientIpFrom({ cfConnectingIp, forwardedFor, realIp }) ?? "unknown";
}

/** Escape the five HTML-significant characters for safe email interpolation. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * MMG-11: a form sent sooner than this after it appeared was not filled in by a
 * person (the Turnstile check alone takes about this long). Low on purpose: a
 * visitor whose browser autofills and who submits at once must not be caught.
 */
export const MIN_SUBMIT_MS = 2000;

/** True when the browser reported a time-to-submit below MIN_SUBMIT_MS. Absent is not too fast. */
export function submittedTooFast(elapsedMs: number | null | undefined): boolean {
  return (
    typeof elapsedMs === "number" &&
    Number.isFinite(elapsedMs) &&
    elapsedMs < MIN_SUBMIT_MS
  );
}

/**
 * Server-side spam heuristic, applied after schema validation. Routes a
 * submission to status='spam' (without notifying) when the honeypot field is
 * filled or the form was sent faster than a person can (MMG-11). The row is
 * stored, and the daily agenda email lists the last 24 hours of flagged rows so
 * a real client caught by mistake is seen within a day.
 *
 * MMG-M10: links are not judged here. A URL in the name, or 3 or more in the
 * description, is refused by the schema (src/lib/validation/lead.ts) with a
 * message the visitor can act on, so a real client fixes it at once and the
 * firm hears at once. The two branches that checked the same here could never
 * be reached and were removed.
 *
 * `honeypot` is the form's hidden field (HONEYPOT_FIELD); `company` is its old
 * name, still read for held enquiries and bots that post it. `fullName` and
 * `description` are still taken, so callers stay as they are.
 */
export function detectSpam(input: {
  fullName: string;
  description?: string | null;
  honeypot?: string | null;
  company?: string | null;
  elapsedMs?: number | null;
}): boolean {
  const honeypotTripped =
    (input.honeypot ?? "").trim() !== "" || (input.company ?? "").trim() !== "";
  return honeypotTripped || submittedTooFast(input.elapsedMs);
}
