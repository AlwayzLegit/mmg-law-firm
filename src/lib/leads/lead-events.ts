/**
 * Lead event markers (OPS-372). Two kinds of thing must be counted even while the
 * database is down, so the counts cannot live in the database:
 *
 *   not-stored      an enquiry or text the database refused (the visitor still got an answer,
 *                   the front Worker holds the enquiry, OPS-398)
 *   pointer-failed  a stored enquiry whose pointer to the Leads board was refused or not sent
 *
 * Each event is one small object in the private R2 bucket the app Worker already binds
 * (NEXT_INC_CACHE_R2_BUCKET), under lead-events/[kind]/[YYYY-MM-DD UTC]/[id].json. The object
 * holds only the kind, the lead id and a time: no name, phone, email or text. R2 answers when
 * Supabase does not, and needs no migration and no key.
 *
 * Standard: a transactional outbox counts what it could not deliver; data minimisation, the
 * marker holds an id and a time and nothing a visitor typed. Every function here never throws.
 */
import { getCloudflareContext } from "@opennextjs/cloudflare";

export const EVENT_PREFIX = "lead-events/";
export const EVENT_KINDS = ["not-stored", "pointer-failed"] as const;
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

/** Writes one marker. Returns false when it could not (no bucket, a bad id, an error, a timeout). */
export async function recordLeadEventWith(
  bucket: EventBucket | null,
  kind: LeadEventKind,
  id: string,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    if (!bucket || !ID.test(id) || !EVENT_KINDS.includes(kind)) return false;
    await within(
      Promise.resolve(
        bucket.put(
          eventKey(kind, id, now),
          JSON.stringify({ kind, id, at: now.toISOString() }),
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

export function countLeadEvents24h(
  kind: LeadEventKind,
): Promise<number | null> {
  return countLeadEvents24hWith(eventBucket(), kind);
}

export function recordLastStored(): Promise<boolean> {
  return recordLastStoredWith(eventBucket());
}

export function readLastStoredAt(): Promise<string | null> {
  return readLastStoredAtWith(eventBucket());
}
