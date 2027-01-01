/**
 * Lead event markers (OPS-372). Two kinds of thing must be counted even while the
 * database is down, so the counts cannot live in the database:
 *
 *   not-stored      an enquiry or text the database refused (the visitor still got an answer,
 *                   the front Worker holds the enquiry, OPS-398)
 *   pointer-failed  a stored enquiry whose pointer to the Leads board was refused or not sent
 *   draft-ok        a reply draft was made and stored for an enquiry (OPS-728)
 *   draft-failed    a reply draft was asked for and not made; the marker also holds one reason
 *                   word from a closed set (OPS-728), so a run can read why from /api/health
 *   draft-none      the model said nobody asked for help (a test, an advert), so no reply was written:
 *                   a right answer, not a failure, so it is kept apart and /api/health counts it
 *                   as neither
 *
 * Each event is one small object in the private R2 bucket the app Worker already binds
 * (NEXT_INC_CACHE_R2_BUCKET), under lead-events/[kind]/[YYYY-MM-DD UTC]/[id].json. The object
 * holds only the kind, the lead id and a time (and, for draft-failed, the reason word): no name,
 * phone, email or text a visitor typed or a model wrote. R2 answers when
 * Supabase does not, and needs no migration and no key.
 *
 * Standard: a transactional outbox counts what it could not deliver; data minimisation, the
 * marker holds an id and a time and nothing a visitor typed. Every function here never throws.
 */
import { getCloudflareContext } from "@opennextjs/cloudflare";

import { NO_REPLY_NEEDED } from "./draft-rules";

export const EVENT_PREFIX = "lead-events/";
export const EVENT_KINDS = [
  "not-stored",
  "pointer-failed",
  "draft-ok",
  "draft-failed",
  "draft-none",
] as const;
export type LeadEventKind = (typeof EVENT_KINDS)[number];

export const WRITE_TIMEOUT_MS = 2_000;
export const COUNT_TIMEOUT_MS = 3_000;
const LIST_PAGE = 1_000;
const MAX_PAGES = 5;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export const LAST_STORED_KEY = `${EVENT_PREFIX}last-stored.json`;

export type EventBucket = {
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{
    objects: { key: string; uploaded: Date }[];
    truncated: boolean;
    cursor?: string;
  }>;
};

const day = (d: Date) => d.toISOString().slice(0, 10);

const REASON = /^[a-z0-9 :]{1,40}$/;

/**
 * The reason word of a draft-failed marker (OPS-728): cut to 40 characters and kept only when it is
 * lower-case letters, digits, spaces and colons, else "other". The words come from the site's own
 * code (drafts.ts), never from visitor text, but the check keeps it so whatever the code does later.
 */
export function cleanReason(reason: unknown): string {
  const cut = typeof reason === "string" ? reason.slice(0, 40) : "";
  return REASON.test(cut) ? cut : "other";
}

export function eventKey(kind: LeadEventKind, id: string, now: Date): string {
  return `${EVENT_PREFIX}${kind}/${day(now)}/${id}.json`;
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Writes one marker. Returns false when it could not (no bucket, a bad id, an error, a timeout).
 * `reason` is written for draft-failed only (OPS-728), after cleanReason.
 */
export async function recordLeadEventWith(
  bucket: EventBucket | null,
  kind: LeadEventKind,
  id: string,
  now: Date = new Date(),
  reason?: string,
): Promise<boolean> {
  try {
    if (!bucket || !ID.test(id) || !EVENT_KINDS.includes(kind)) return false;
    await within(
      Promise.resolve(
        bucket.put(
          eventKey(kind, id, now),
          JSON.stringify({
            kind,
            id,
            at: now.toISOString(),
            ...(kind === "draft-failed" ? { reason: cleanReason(reason) } : {}),
          }),
          {
            httpMetadata: { contentType: "application/json" },
          },
        ),
      ),
      WRITE_TIMEOUT_MS,
    );
    return true;
  } catch {
    console.warn(`[leads] event not recorded: ${kind}`);
    return false;
  }
}

/**
 * The markers of one kind uploaded in the last 24 hours, or null when it cannot be counted
 * (no bucket, an error, or no answer in 3 seconds). Reads today's and yesterday's prefix.
 */
export async function countLeadEvents24hWith(
  bucket: EventBucket | null,
  kind: LeadEventKind,
  now: Date = new Date(),
): Promise<number | null> {
  if (!bucket) return null;
  const since = now.getTime() - 24 * 3_600_000;
  const count = async (): Promise<number> => {
    let total = 0;
    for (const d of [now, new Date(now.getTime() - 24 * 3_600_000)]) {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await bucket.list({
          prefix: `${EVENT_PREFIX}${kind}/${day(d)}/`,
          limit: LIST_PAGE,
          cursor,
        });
        total += res.objects.filter(
          (o) => new Date(o.uploaded).getTime() >= since,
        ).length;
        if (!res.truncated || !res.cursor) break;
        cursor = res.cursor;
      }
    }
    return total;
  };
  try {
    return await within(count(), COUNT_TIMEOUT_MS);
  } catch {
    console.warn(`[leads] events not counted: ${kind}`);
    return null;
  }
}

export type NewestLeadEvent = {
  id: string;
  at: string;
  /** The reason word of a draft-failed marker; null for any other kind. */
  reason: string | null;
};

/**
 * The newest marker of one kind in today's and yesterday's prefix (UTC), read back, or null when
 * there is none or it cannot be read (no bucket, an error, no answer in 3 seconds). Never throws.
 */
export async function readNewestLeadEventWith(
  bucket: EventBucket | null,
  kind: LeadEventKind,
  now: Date = new Date(),
): Promise<NewestLeadEvent | null> {
  if (!bucket) return null;
  const read = async (): Promise<NewestLeadEvent | null> => {
    let newest: { key: string; at: number } | null = null;
    for (const d of [now, new Date(now.getTime() - 24 * 3_600_000)]) {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await bucket.list({
          prefix: `${EVENT_PREFIX}${kind}/${day(d)}/`,
          limit: LIST_PAGE,
          cursor,
        });
        for (const o of res.objects) {
          const at = new Date(o.uploaded).getTime();
          if (Number.isFinite(at) && (!newest || at > newest.at))
            newest = { key: o.key, at };
        }
        if (!res.truncated || !res.cursor) break;
        cursor = res.cursor;
      }
    }
    if (!newest) return null;
    const obj = await bucket.get(newest.key);
    if (!obj) return null;
    const m = JSON.parse(await obj.text()) as {
      id?: unknown;
      at?: unknown;
      reason?: unknown;
    };
    const at = typeof m.at === "string" ? new Date(m.at) : null;
    if (typeof m.id !== "string" || !ID.test(m.id)) return null;
    if (!at || !Number.isFinite(at.getTime())) return null;
    return {
      id: m.id,
      at: at.toISOString(),
      reason: kind === "draft-failed" ? cleanReason(m.reason) : null,
    };
  };
  try {
    return await within(read(), COUNT_TIMEOUT_MS);
  } catch {
    console.warn(`[leads] newest event not read: ${kind}`);
    return null;
  }
}

/**
 * Why one lead has no draft, from its own markers: the reason word of its draft-failed marker, "no
 * reply needed" for a draft-none marker, or
 * "pointer failed" when the board could not be reached (the draft is only asked for after that).
 * Null when it has neither or they cannot be read. The markers are written within a minute of the
 * enquiry, so its own day (UTC) and the next are the only places to look. Never throws.
 */
export async function readLeadDraftFailureWith(
  bucket: EventBucket | null,
  id: string,
  createdAt: string,
): Promise<string | null> {
  const made = new Date(createdAt);
  if (!bucket || !ID.test(id) || !Number.isFinite(made.getTime())) return null;
  const days = [made, new Date(made.getTime() + 24 * 3_600_000)];
  const read = async (): Promise<string | null> => {
    for (const d of days) {
      const obj = await bucket.get(eventKey("draft-failed", id, d));
      if (!obj) continue;
      const m = JSON.parse(await obj.text()) as { reason?: unknown };
      return cleanReason(m.reason);
    }
    for (const d of days) {
      if (await bucket.get(eventKey("draft-none", id, d)))
        return NO_REPLY_NEEDED;
    }
    for (const d of days) {
      if (await bucket.get(eventKey("pointer-failed", id, d)))
        return "pointer failed";
    }
    return null;
  };
  try {
    return await within(read(), COUNT_TIMEOUT_MS);
  } catch {
    return null;
  }
}

/** Marks the time the site last stored a (non-spam) enquiry. Never throws; false when it could not. */
export async function recordLastStoredWith(
  bucket: EventBucket | null,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    if (!bucket) return false;
    await within(
      Promise.resolve(
        bucket.put(LAST_STORED_KEY, JSON.stringify({ at: now.toISOString() }), {
          httpMetadata: { contentType: "application/json" },
        }),
      ),
      WRITE_TIMEOUT_MS,
    );
    return true;
  } catch {
    console.warn("[leads] last stored time not recorded");
    return false;
  }
}

/** The time of the last stored enquiry, or null (no bucket, no marker, an error or no answer in 3 seconds). */
export async function readLastStoredAtWith(
  bucket: EventBucket | null,
): Promise<string | null> {
  if (!bucket) return null;
  try {
    const obj = await within(bucket.get(LAST_STORED_KEY), COUNT_TIMEOUT_MS);
    if (!obj) return null;
    const at = (
      JSON.parse(await within(obj.text(), COUNT_TIMEOUT_MS)) as { at?: unknown }
    ).at;
    const t = typeof at === "string" ? new Date(at) : null;
    return t && Number.isFinite(t.getTime()) ? t.toISOString() : null;
  } catch {
    return null;
  }
}

// ── The Worker's own bucket, read per request ───────────────────────────────

export function eventBucket(): EventBucket | null {
  try {
    const env = getCloudflareContext().env as {
      NEXT_INC_CACHE_R2_BUCKET?: EventBucket;
    };
    return env.NEXT_INC_CACHE_R2_BUCKET ?? null;
  } catch {
    return null; // not inside a Cloudflare request
  }
}

export function recordLeadEvent(
  kind: LeadEventKind,
  id: string,
): Promise<boolean> {
  return recordLeadEventWith(eventBucket(), kind, id);
}

/** The marker kind for how a draft ended: null is a made draft, else its reason word. */
export function draftEventKind(reason: string | null): LeadEventKind {
  if (reason === null) return "draft-ok";
  return reason === NO_REPLY_NEEDED ? "draft-none" : "draft-failed";
}

/**
 * Records how a reply draft ended (OPS-728): draft-ok when `reason` is null, draft-none when no reply
 * was needed, else draft-failed with that reason word. A separate function from recordLeadEvent, which stays the two failure kinds of
 * OPS-372 (not-stored, pointer-failed) with two arguments.
 */
export function recordDraftEvent(
  id: string,
  reason: string | null,
): Promise<boolean> {
  return recordLeadEventWith(
    eventBucket(),
    draftEventKind(reason),
    id,
    new Date(),
    reason ?? undefined,
  );
}

export function countLeadEvents24h(
  kind: LeadEventKind,
): Promise<number | null> {
  return countLeadEvents24hWith(eventBucket(), kind);
}

export function readNewestLeadEvent(
  kind: LeadEventKind,
): Promise<NewestLeadEvent | null> {
  return readNewestLeadEventWith(eventBucket(), kind);
}

export function recordLastStored(): Promise<boolean> {
  return recordLastStoredWith(eventBucket());
}

export function readLastStoredAt(): Promise<string | null> {
  return readLastStoredAtWith(eventBucket());
}
