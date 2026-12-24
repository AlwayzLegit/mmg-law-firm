/**
 * A deadline on tag cache reads (OPS-755).
 *
 * On 2026-12-21 the lead form page took over 15 s to render because one
 * DOShardedTagCache shard stopped answering for about a minute (Workers Logs,
 * OPS-758). OpenNext's sharded tag cache awaits every shard a page's tags fall
 * in, with no timeout, so a call that never answers is not an error and the
 * render just waits until the Worker is cancelled. Every cached page read
 * checks its tags, so any page on the stuck shard hangs, /contact included.
 *
 * `withReadDeadline` wraps the three read methods only. A read that has not
 * answered after TAG_READ_DEADLINE_MS gets the answer OpenNext itself gives
 * when a read fails (0 / false: "not revalidated", serve the cached entry).
 * After one timeout the isolate skips tag reads for TAG_READ_SKIP_MS, so a page
 * with many cache reads does not pay the deadline for each. A skipped read can
 * serve an edited page unrevalidated for at most that long, in that isolate.
 * writeTags is not touched: a write that timed out would drop an invalidation
 * silently.
 *
 * OPS-796: writeTags gets a deadline too, by `withWriteDeadline`. The caller
 * (an admin save that revalidates a tag) is released after TAG_WRITE_DEADLINE_MS,
 * but the write is NOT abandoned: it keeps running in the background through
 * `keepAlive` (ctx.waitUntil), so it still lands when the shard answers, and
 * every timed-out write leaves one marker under WRITE_TIMEOUT_PREFIX, counted as
 * tagCacheWriteTimeouts24h on /api/health. Nothing is dropped silently: a write
 * that never lands is counted, and saving again repeats it. A write that fails
 * with an error inside the deadline still rejects as before (OpenNext's own
 * retry and dead letter path run first).
 */

/** Healthy shard calls answer in under 300 ms (Workers Logs, OPS-755). */
export const TAG_READ_DEADLINE_MS = 2_000;
/** How long an isolate answers without reading after a timeout. */
export const TAG_READ_SKIP_MS = 60_000;
/**
 * How long a save waits for its tag writes (OPS-796). Longer than the read
 * deadline: a write is rarer, goes to every replica, and a timed-out one costs
 * more than a slow save.
 */
export const TAG_WRITE_DEADLINE_MS = 5_000;
/**
 * R2 prefix of the empty marker objects, one per write that hit the deadline
 * (OPS-796). The key holds a time only: no path, no tag and no visitor data.
 */
export const WRITE_TIMEOUT_PREFIX = "diagnostics/tag-cache-write-timeouts/";
/**
 * R2 prefix of the empty marker objects, one per absorbed hang. The key holds a
 * time only: no path, no tag and no visitor data.
 */
export const TIMEOUT_PREFIX = "diagnostics/tag-cache-timeouts/";

const READ_METHODS = [
  "getLastRevalidated",
  "hasBeenRevalidated",
  "isStale",
] as const;
export type TagReadMethod = (typeof READ_METHODS)[number];

/** What OpenNext answers when a tag read fails (catch in do-sharded-tag-cache). */
const SAFE_ANSWER: Record<TagReadMethod, number | boolean> = {
  getLastRevalidated: 0,
  hasBeenRevalidated: false,
  isStale: false,
};

type AnyFn = (...args: never[]) => Promise<unknown>;

export type DeadlineOptions = {
  /** Called once per skip window, when a read hit the deadline. Never throws into the page. */
  onTimeout?: (method: TagReadMethod) => void;
  now?: () => number;
  deadlineMs?: number;
  skipMs?: number;
};

/**
 * Wraps the read methods of `tagCache` in place and returns it. A method the
 * instance does not have is left alone. Never throws.
 */
export function withReadDeadline<T extends object>(
  tagCache: T,
  options: DeadlineOptions = {},
): T {
  const now = options.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? TAG_READ_DEADLINE_MS;
  const skipMs = options.skipMs ?? TAG_READ_SKIP_MS;
  let skipUntil = 0;
  const target = tagCache as Record<string, unknown>;

  for (const method of READ_METHODS) {
    const original = target[method];
    if (typeof original !== "function") continue;
    const bound = (original as AnyFn).bind(tagCache) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    const answer = SAFE_ANSWER[method];

    target[method] = (...args: unknown[]): Promise<unknown> => {
      if (now() < skipUntil) return Promise.resolve(answer);
      return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          // Several reads of one page can time out together: one skip window,
          // one marker.
          if (now() >= skipUntil) {
            skipUntil = now() + skipMs;
            try {
              options.onTimeout?.(method);
            } catch {
              // a failed marker must never fail the page
            }
          }
          resolve(answer);
        }, deadlineMs);
        bound(...args).then(
          (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    };
  }
  return tagCache;
}

export type WriteDeadlineOptions = {
  deadlineMs?: number;
  /** Called once per write that hit the deadline. Never throws into the caller. */
  onTimeout?: () => void;
  /** Receives the still pending write so it goes on in the background (ctx.waitUntil). */
  keepAlive?: (pending: Promise<unknown>) => void;
};

/**
 * Wraps a tag write (OPS-796). A write that settles inside the deadline resolves
 * or rejects exactly as the original does. A write that has not settled by then
 * is handed to `keepAlive` so it continues, `onTimeout` is called once, and the
 * caller gets undefined (the write is no longer awaited). No skip window: every
 * write is attempted. Never throws on its own account.
 */
export function withWriteDeadline<A extends unknown[]>(
  writeFn: (...args: A) => Promise<unknown>,
  options: WriteDeadlineOptions = {},
): (...args: A) => Promise<void> {
  const deadlineMs = options.deadlineMs ?? TAG_WRITE_DEADLINE_MS;
  return (...args: A): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      const pending = Promise.resolve(writeFn(...args));
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          options.keepAlive?.(
            pending.catch((err) =>
              console.error("[tag-cache-deadline] late write failed", err),
            ),
          );
        } catch {
          // a failed hand-over must never fail the save
        }
        try {
          options.onTimeout?.();
        } catch {
          // a failed marker must never fail the save
        }
        resolve();
      }, deadlineMs);
      pending.then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
}

/** The one call of an R2 bucket the count uses (same shape as held-count.ts). */
export type TimeoutBucket = {
  list(options: {
    prefix: string;
    limit?: number;
    cursor?: string;
    startAfter?: string;
  }): Promise<{
    objects: { key: string; uploaded?: Date | string }[];
    truncated: boolean;
    cursor?: string;
  }>;
};

const MAX_KEYS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function markerTime(
  object: { key: string; uploaded?: Date | string },
  prefix: string,
): number | null {
  const raw = object.uploaded ?? object.key.slice(prefix.length);
  const t = raw instanceof Date ? raw.getTime() : Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

/**
 * How many hangs this app absorbed in the last 24 hours (markers under
 * TIMEOUT_PREFIX; under WRITE_TIMEOUT_PREFIX when that prefix is passed, OPS-796). Keys are ISO times, so they sort oldest first: the listing
 * starts after the 24 hour cutoff, and markers older than that (which nothing
 * deletes) can never use up the read budget. At most 1,000 keys are read. null when there is no bucket
 * or the list fails: "not counted", never an error. A number only.
 */
export async function readTagCacheTimeouts(
  bucket: TimeoutBucket | null | undefined,
  now: number = Date.now(),
  prefix: string = TIMEOUT_PREFIX,
): Promise<number | null> {
  if (!bucket) return null;
  try {
    let count = 0;
    let read = 0;
    let cursor: string | undefined;
    const startAfter = prefix + new Date(now - DAY_MS).toISOString();
    do {
      const page = await bucket.list({
        prefix,
        limit: MAX_KEYS - read,
        cursor,
        startAfter,
      });
      for (const object of page.objects) {
        read++;
        const at = markerTime(object, prefix);
        if (at !== null && now - at <= DAY_MS) count++;
      }
      cursor = page.truncated && read < MAX_KEYS ? page.cursor : undefined;
    } while (cursor);
    return count;
  } catch {
    return null;
  }
}
