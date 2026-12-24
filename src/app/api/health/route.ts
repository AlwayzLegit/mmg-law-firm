import { NextResponse } from "next/server";

import { publicHealth } from "@/lib/health";
import { cachedHealth } from "@/lib/health-cache";
import { getHeldBucket } from "@/lib/leads/held-bucket";
import {
  WRITE_TIMEOUT_PREFIX,
  readTagCacheTimeouts,
} from "@/lib/cloudflare/tag-cache-deadline";
import { readHeldLeads } from "@/lib/leads/held-count";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health: whether the database answers (OPS-27). 200 when healthy,
 * 503 when not. Public, read-only, no secret and no client data in the body
 * (see src/lib/health.ts). It also shows two server-error counts (OPS-21),
 * numbers only. Never cached: the front Worker passes /api/ through
 * to the app Worker and does not store it, so this always shows the app Worker
 * and the database as they are now. Other methods answer 405.
 *
 * `heldLeads` (OPS-399) is the number of enquiries the front Worker is holding
 * for replay, or null when it cannot be counted. A number only; it never
 * changes `ok`, `failing` or the status code. `heldLeadsStale` (audit MMG-L1)
 * is how many of them were held more than two hours ago, so the monitor can
 * raise an alarm before the 7 day lifecycle rule deletes them; also a number
 * or null that never changes `ok`.
 *
 * The body is built at most once every 15 seconds per isolate (audit MMG-M7,
 * src/lib/health-cache.ts), so a loop of requests cannot turn into a loop of
 * database and R2 reads. The answer to the client is still never stored.
 *
 * `tagCacheTimeouts24h` (OPS-755) is how many times in the last 24 hours a
 * tag cache read hit its 2 second deadline and was answered without waiting
 * (src/lib/cloudflare/tag-cache-deadline.ts), or null when it cannot be
 * counted. A number or null only; it never changes `ok`, `failing` or the
 * status code.
 *
 * `tagCacheWriteTimeouts24h` (OPS-796) is the same count for tag cache writes
 * that were not answered in 5 seconds and went on in the background: a number
 * or null, never changing `ok`, `failing` or the status code.
 */
export async function GET() {
  const body = await cachedHealth(async () => {
    const bucketRead = getHeldBucket();
    const [health, held, tagCacheTimeouts24h, tagCacheWriteTimeouts24h] =
      await Promise.all([
        publicHealth(),
        bucketRead.then((bucket) => readHeldLeads(bucket)),
        bucketRead.then((bucket) => readTagCacheTimeouts(bucket)),
        bucketRead.then((bucket) =>
          readTagCacheTimeouts(bucket, Date.now(), WRITE_TIMEOUT_PREFIX),
        ),
      ]);
    return {
      ...health,
      heldLeads: held.count,
      heldLeadsStale: held.stale,
      tagCacheTimeouts24h,
      tagCacheWriteTimeouts24h,
    };
  });
  return NextResponse.json(body, {
    status: body.ok ? 200 : 503,
    headers: {
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
