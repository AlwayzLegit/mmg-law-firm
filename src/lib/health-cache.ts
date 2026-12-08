/**
 * A short cache for the GET /api/health body (audit MMG-M7).
 *
 * The endpoint is public and each call runs the database check and lists the
 * held-leads prefix in R2. Without a cache a loop of requests adds load to a
 * database that may already be struggling, and the answer tells the caller
 * when it hurts. One body is now kept for HEALTH_CACHE_MS in the isolate, and
 * calls that arrive while it is being built share the same work. The monitor
 * and the deploy smoke step read the endpoint minutes apart, and a fresh
 * deploy starts with an empty cache, so a 15 second old answer changes nothing
 * for them.
 */
export const HEALTH_CACHE_MS = 15_000;

type Entry<T> = { at: number; value: Promise<T> };

let entry: Entry<unknown> | null = null;

export function cachedHealth<T>(
  build: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  const t = now();
  if (entry && t - entry.at < HEALTH_CACHE_MS) {
    return entry.value as Promise<T>;
  }
  const value = build();
  const mine: Entry<unknown> = { at: t, value };
  entry = mine;
  // A build that throws is never kept: the next call tries again.
  value.catch(() => {
    if (entry === mine) entry = null;
  });
  return value;
}

/** Tests only: forget the kept body. */
export function resetHealthCache(): void {
  entry = null;
}
