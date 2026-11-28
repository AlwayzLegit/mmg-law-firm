import { HOLD_PREFIX } from "@/lib/cloudflare/lead-hold";

/** The one call of an R2 bucket the count uses. */
export type CountBucket = {
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
};

const MAX_KEYS = 1_000;
const SELFTEST_PREFIX = `${HOLD_PREFIX}selftest/`;

/**
 * How many held enquiries (OPS-398) wait under `held-leads/`, self test
 * objects left out. At most 1,000 keys are read. null when there is no bucket
 * or the list fails: "not counted", never an error. A number only; no key and
 * no content leaves this function.
 */
export async function countHeldLeads(
  bucket: CountBucket | null | undefined,
): Promise<number | null> {
  if (!bucket) return null;
  try {
    let count = 0;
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
        if (!object.key.startsWith(SELFTEST_PREFIX)) count++;
      }
      cursor = page.truncated && read < MAX_KEYS ? page.cursor : undefined;
    } while (cursor);
    return count;
  } catch {
    return null;
  }
}
