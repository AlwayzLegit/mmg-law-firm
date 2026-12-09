/**
 * Limits for POST /api/csp-report (audit MMG-L4).
 *
 * The collector takes a body from anyone and forwards each violation to
 * Sentry, so a loop of large or repeated reports could use up the Sentry
 * quota. A body over MAX_REPORT_BYTES is dropped unread, at most
 * MAX_VIOLATIONS_PER_REPORT violations of one body are forwarded, and one
 * isolate forwards at most MAX_FORWARDS_PER_MINUTE a minute. Reports beyond
 * that are dropped silently: a real policy problem repeats, so it still shows.
 */
export const MAX_REPORT_BYTES = 8 * 1024;
export const MAX_VIOLATIONS_PER_REPORT = 5;
export const MAX_FORWARDS_PER_MINUTE = 20;

/** The body as text, or null when it is larger than MAX_REPORT_BYTES. */
export async function readCappedReport(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_REPORT_BYTES) return null;
  const text = await request.text();
  // Bytes, not characters: a body of wide characters is larger than its length.
  if (new TextEncoder().encode(text).length > MAX_REPORT_BYTES) return null;
  return text;
}

let windowStart = 0;
let used = 0;

/** May one more violation be forwarded now? Counts it when it may. */
export function takeForwardBudget(now: number = Date.now()): boolean {
  if (now - windowStart >= 60_000) {
    windowStart = now;
    used = 0;
  }
  if (used >= MAX_FORWARDS_PER_MINUTE) return false;
  used++;
  return true;
}

/** Tests only. */
export function resetForwardBudget(): void {
  windowStart = 0;
  used = 0;
}
