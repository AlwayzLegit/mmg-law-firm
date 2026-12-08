import { HOLD_PREFIX } from "@/lib/cloudflare/lead-hold";

/** The one call of an R2 bucket the count uses. */
export type CountBucket = {
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{
    objects: { key: string; uploaded?: Date | string }[];
    truncated: boolean;
    cursor?: string;
  }>;
};

const MAX_KEYS = 1_000;
const SELFTEST_PREFIX = `${HOLD_PREFIX}selftest/`;

/**
 * A held enquiry older than this is one the replay should have put into leads
 * already (audit MMG-L1). The replay runs every few minutes while a database
 * answers, so two hours means it is off or failing, and the 7 day lifecycle
 * rule on held-leads/ is getting closer.
 */
export const HELD_STALE_MS = 2 * 60 * 60 * 1000;

export type HeldLeadsCount = {
  /** Held enquiries waiting, self test objects left out. */
  count: number | null;
  /** Of those, how many were held more than HELD_STALE_MS ago. */
  stale: number | null;
};

function uploadedAt(value: Date | string | undefined): number | null {
  if (value === undefined) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/**
 * How many held enquiries (OPS-398) wait under `held-leads/`, self test
 * objects left out, and how many of them are older than two hours (MMG-L1).
 * At most 1,000 keys are read. null when there is no bucket or the list fails:
 * "not counted", never an error. Numbers only; no key and no content leaves
 * this function. An object without a readable upload time is counted but never
 * called stale.
 */
export async function readHeldLeads(
  bucket: CountBucket | null | undefined,
  now: number = Date.now(),
): Promise<HeldLeadsCount> {
  if (!bucket) return { count: null, stale: null };
  try {
    let count = 0;
    let stale = 0;
    let read = 0;
    let cursor: string | undefined;
    do {
      const page = await bucket.list({
        prefix: HOLD_PREFIX,
        limit: MAX_KEYS - read,
        cursor,
      });
      for (const object of page.objects) {
        read++;
        if (object.key.startsWith(SELFTEST_PREFIX)) continue;
        count++;
        const at = uploadedAt(object.uploaded);
        if (at !== null && now - at > HELD_STALE_MS) stale++;
      }
      cursor = page.truncated && read < MAX_KEYS ? page.cursor : undefined;
    } while (cursor);
    return { count, stale };
  } catch {
    return { count: null, stale: null };
  }
}

/** The number of held enquiries only (see readHeldLeads). */
export async function countHeldLeads(
  bucket: CountBucket | null | undefined,
): Promise<number | null> {
  return (await readHeldLeads(bucket)).count;
}
