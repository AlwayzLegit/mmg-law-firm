/**
 * Held enquiries (OPS-398). The front Worker sits in front of POST /api/leads.
 * While the database is down the app answers 500 `db-insert-failed` (or does
 * not answer at all), and the enquiry is lost. This module catches those
 * outcomes, and since MMG-10 any other 5xx or failed call, on the front Worker, writes the enquiry to the private R2
 * bucket the Worker already binds, and answers the visitor with the normal
 * thank-you only after the copy is stored (fail closed).
 *
 * Standard: store-and-forward with idempotent replay (the outbox pattern).
 * Data minimisation and storage limitation for the held copy: it is kept only
 * to deliver the enquiry, and a lifecycle rule deletes it within 7 days. The
 * replay into `leads` is a separate row (OPS-399).
 *
 * What is held: the lead fields the form posted (without the Turnstile token)
 * and a consent record (time received, IP, user agent). A 500 `db-insert-failed`
 * proves the body already passed validation and Turnstile in the app. In the
 * timeout case that proof is missing, so the copy is deleted again as soon as
 * the app answers with a 4xx or with a stored lead.
 *
 * MMG-10: the same goes for every other way the app can fail. Any other 5xx
 * answer (the app threw on start, Next's own 500 page, a 502 or 503) is held
 * as `app-error`, and a service binding call that rejects is held as
 * `app-unreachable`. Both are unverified like the timeout: nothing proves the
 * body passed validation or Turnstile, so the replay validates it again, runs
 * the spam check and tags the lead captcha-unchecked (isUnverifiedHold below).
 * A 4xx still passes through untouched.
 *
 * Relative imports only: this file is bundled by wrangler, not by Next.
 *
 * Logs are fixed words. Never a lead field, the IP or the object key.
 */

export const HOLD_PREFIX = "held-leads/";
export const MAX_BODY_BYTES = 32_768;
export const APP_DEADLINE_MS = 15_000;
export const LATE_WAIT_MS = 25_000;

export type HoldBucket = {
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
};

/** The app's service binding (structural: the Workers types are not loaded for src/). */
export type AppBinding = { fetch(request: Request): Promise<Response> };

export type HoldContext = { waitUntil(promise: Promise<unknown>): void };

export type HoldEnv = {
  /** The app Worker. */
  APP: AppBinding;
  /** The private R2 bucket (mmg-law-firm-cache, or its staging twin). */
  PAGES: HoldBucket;
  /** "1" on staging only: enables the self test below. */
  HOLD_SELFTEST?: string;
};

export type HeldLead = {
  v: 1;
  receivedAt: string;
  reason: "db-insert-failed" | "app-timeout" | "app-error" | "app-unreachable";
  lead: Record<string, unknown>;
  consent: { ip: string | null; userAgent: string | null };
};

/**
 * True for a copy held without proof that the app validated the body and checked
 * Turnstile: every reason except the app's own 500 `db-insert-failed`.
 */
export function isUnverifiedHold(reason: HeldLead["reason"]): boolean {
  return reason !== "db-insert-failed";
}

const STAGING_HOST = "staging.mmg-lawfirm.com";
const SELFTEST_HEADER = "x-hold-selftest";

const TIMEOUT = Symbol("timeout");

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** First client address the platform reports; nothing else is read. */
function clientIp(request: Request): string | null {
  const direct = request.headers.get("cf-connecting-ip");
  if (direct) return direct.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withBody(request: Request, text: string): Request {
  return new Request(request.url, { method: request.method, headers: request.headers, body: text });
}

function heldRecord(
  request: Request,
  lead: Record<string, unknown>,
  reason: HeldLead["reason"],
  receivedAt: Date,
): HeldLead {
  const { turnstileToken: _token, ...rest } = lead;
  void _token;
  return {
    v: 1,
    receivedAt: receivedAt.toISOString(),
    reason,
    lead: rest,
    consent: { ip: clientIp(request), userAgent: request.headers.get("user-agent") },
  };
}

function heldKey(receivedAt: Date): string {
  const day = receivedAt.toISOString().slice(0, 10);
  return `${HOLD_PREFIX}${day}/${crypto.randomUUID()}.json`;
}

async function store(bucket: HoldBucket, key: string, record: HeldLead): Promise<boolean> {
  try {
    await bucket.put(key, JSON.stringify(record), { httpMetadata: { contentType: "application/json" } });
    console.warn(`[lead-hold] held reason=${record.reason}`);
    return true;
  } catch {
    console.warn("[lead-hold] put failed");
    return false;
  }
}

/** `{ ok: true, persisted: false }`: the form shows the thank-you; not counted as stored. */
function thankYou(extra: Record<string, unknown> = {}): Response {
  return json({ ok: true, persisted: false, ...extra }, 200);
}

async function isInsertFailure(res: Response): Promise<boolean> {
  if (res.status !== 500) return false;
  try {
    const body: unknown = await res.clone().json();
    return isPlainObject(body) && body.error === "db-insert-failed";
  } catch {
    return false;
  }
}

/** After a timeout hold: wait for the app's real answer and drop the copy if the app dealt with it. */
async function settleLate(
  app: Promise<Response>,
  bucket: HoldBucket,
  key: string,
  wait: (ms: number) => Promise<typeof TIMEOUT>,
): Promise<void> {
  let late: Response | typeof TIMEOUT;
  try {
    late = await Promise.race([app, wait(LATE_WAIT_MS)]);
  } catch {
    return;
  }
  if (late === TIMEOUT) return;
  let handled = false;
  if (late.status >= 400 && late.status < 500) {
    handled = true;
  } else if (late.status >= 200 && late.status < 300) {
    try {
      const body: unknown = await late.clone().json();
      handled = isPlainObject(body) && body.persisted === true;
    } catch {
      handled = false;
    }
  }
  if (!handled) return;
  try {
    await bucket.delete(key);
    console.warn(`[lead-hold] released status=${late.status}`);
  } catch {
    console.warn("[lead-hold] release failed");
  }
}

function timer(ms: number): { wait: Promise<typeof TIMEOUT>; cancel: () => void } {
  let id: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<typeof TIMEOUT>((resolve) => {
    id = setTimeout(() => resolve(TIMEOUT), ms);
  });
  return { wait, cancel: () => clearTimeout(id) };
}

/** Staging only: proves the hold without a database fault. Never calls the app. */
async function selfTest(request: Request, env: HoldEnv, body: Record<string, unknown>, now: () => number): Promise<Response> {
  const receivedAt = new Date(now());
  const id = crypto.randomUUID();
  const key = `${HOLD_PREFIX}selftest/${id}.json`;
  const ok = await store(env.PAGES, key, heldRecord(request, body, "db-insert-failed", receivedAt));
  if (!ok) return json({ ok: false, error: "db-insert-failed" }, 500);
  return thankYou({ selftest: id });
}

/**
 * The request body as text when it is at most `limit` bytes. Past the limit it
 * stops reading and returns a request that carries the bytes read so far and
 * then the rest of the original stream, so an oversized upload is never held in
 * memory whole (at most the limit plus one chunk) and reaches the app complete.
 */
async function readBounded(request: Request, limit: number): Promise<{ text: string } | { over: Request }> {
  if (!request.body) return { text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > limit) {
      const rest = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      const over = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: rest,
        duplex: "half",
      } as RequestInit);
      return { over };
    }
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(all) };
}

export async function handleLeadPost(
  request: Request,
  env: HoldEnv,
  ctx: HoldContext,
  now: () => number = Date.now,
): Promise<Response> {
  // A body that declares more than the limit is never read here: it goes to the
  // app as it came, streaming, exactly as before this module existed.
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return env.APP.fetch(request);

  const read = await readBounded(request, MAX_BODY_BYTES);
  // Over the limit with no declared length: the bytes read plus the rest stream on.
  if ("over" in read) return env.APP.fetch(read.over);
  const text = read.text;
  const forward = () => env.APP.fetch(withBody(request, text));

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!isPlainObject(parsed)) return forward();

  if (
    env.HOLD_SELFTEST === "1" &&
    new URL(request.url).host === STAGING_HOST &&
    request.headers.get(SELFTEST_HEADER) === "1"
  ) {
    return selfTest(request, env, parsed, now);
  }

  const app = forward();
  const deadline = timer(APP_DEADLINE_MS);
  let first: Response | typeof TIMEOUT;
  try {
    first = await Promise.race([app, deadline.wait]);
  } catch {
    // MMG-10: the binding call itself rejected (the app Worker threw or could not
    // start). The enquiry is held unverified; before, the visitor got an error
    // and nothing was kept. The error is not logged: it can quote the request.
    deadline.cancel();
    const failedAt = new Date(now());
    const ok = await store(env.PAGES, heldKey(failedAt), heldRecord(request, parsed, "app-unreachable", failedAt));
    // Nothing was stored: the visitor must not be told "received".
    return ok ? thankYou() : json({ ok: false, error: "db-insert-failed" }, 503);
  }
  deadline.cancel();

  const receivedAt = new Date(now());

  if (first === TIMEOUT) {
    const key = heldKey(receivedAt);
    const ok = await store(env.PAGES, key, heldRecord(request, parsed, "app-timeout", receivedAt));
    if (!ok) {
      // Nothing was stored: the visitor must not be told "received".
      app.catch(() => undefined);
      return json({ ok: false, error: "db-insert-failed" }, 503);
    }
    ctx.waitUntil(settleLate(app, env.PAGES, key, (ms) => timer(ms).wait));
    return thankYou();
  }

  // Below 500 the app dealt with the request itself (stored, 4xx): unchanged.
  if (first.status < 500) return first;

  // The app's own "checked, not stored" answer is verified; any other 5xx is not (MMG-10).
  const reason: HeldLead["reason"] = (await isInsertFailure(first)) ? "db-insert-failed" : "app-error";
  const ok = await store(env.PAGES, heldKey(receivedAt), heldRecord(request, parsed, reason, receivedAt));
  return ok ? thankYou() : first;
}
