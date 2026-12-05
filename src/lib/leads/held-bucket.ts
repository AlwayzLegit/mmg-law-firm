import type { CountBucket } from "@/lib/leads/held-count";
import type { ReplayBucket } from "@/lib/leads/replay-held";

/**
 * The private R2 bucket the front Worker holds enquiries in (OPS-398). The app
 * Worker binds the same bucket as NEXT_INC_CACHE_R2_BUCKET. null when there is
 * no Cloudflare context or binding (next dev, tests); never throws.
 */
export async function getHeldBucket(): Promise<
  (ReplayBucket & CountBucket) | null
> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    const bucket = (
      env as unknown as {
        NEXT_INC_CACHE_R2_BUCKET?: ReplayBucket & CountBucket;
      }
    ).NEXT_INC_CACHE_R2_BUCKET;
    return bucket ?? null;
  } catch {
    return null;
  }
}
