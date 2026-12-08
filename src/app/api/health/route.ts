import { NextResponse } from "next/server";

import { publicHealth } from "@/lib/health";
import { cachedHealth } from "@/lib/health-cache";
import { getHeldBucket } from "@/lib/leads/held-bucket";
import { countHeldLeads } from "@/lib/leads/held-count";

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
 * changes `ok`, `failing` or the status code.
 *
 * The body is built at most once every 15 seconds per isolate (audit MMG-M7,
 * src/lib/health-cache.ts), so a loop of requests cannot turn into a loop of
 * database and R2 reads. The answer to the client is still never stored.
 */
export async function GET() {
  const body = await cachedHealth(async () => {
    const [health, heldLeads] = await Promise.all([
      publicHealth(),
      getHeldBucket().then(countHeldLeads),
    ]);
    return { ...health, heldLeads };
  });
  return NextResponse.json(body, {
    status: body.ok ? 200 : 503,
    headers: {
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
