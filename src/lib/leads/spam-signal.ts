/**
 * The two spam signals the lead API uses (src/lib/leads/intake.ts, detectSpam),
 * kept free of server imports so the browser can apply the same test. The form
 * uses it to leave a submission the server will file as spam out of the
 * Google Analytics `generate_lead` count (src/lib/analytics/stored-lead.ts),
 * without the API telling the visitor how it classified them.
 */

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

/** True when the hidden honeypot field (or its old name, `company`) holds text. */
export function honeypotTripped(input: {
  honeypot?: string | null;
  company?: string | null;
}): boolean {
  return (input.honeypot ?? "").trim() !== "" || (input.company ?? "").trim() !== "";
}

/** The server's spam test, on the values the browser sends. */
export function looksAutomated(input: {
  honeypot?: string | null;
  company?: string | null;
  elapsedMs?: number | null;
}): boolean {
  return honeypotTripped(input) || submittedTooFast(input.elapsedMs);
}
