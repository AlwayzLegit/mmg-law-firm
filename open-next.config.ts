import { defineCloudflareConfig, getCloudflareContext } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import doQueue from "@opennextjs/cloudflare/overrides/queue/do-queue";
import doShardedTagCache from "@opennextjs/cloudflare/overrides/tag-cache/do-sharded-tag-cache";

import { purgeStoredPages, type PurgeBucket } from "./src/lib/cloudflare/page-purge";
import { getPageRenderer, warmStoredPages } from "./src/lib/cloudflare/page-warm";
import {
  TIMEOUT_PREFIX,
  WRITE_TIMEOUT_PREFIX,
  withReadDeadline,
  withWriteDeadline,
} from "./src/lib/cloudflare/tag-cache-deadline";

type PurgeEnv = {
  NEXT_INC_CACHE_R2_BUCKET: PurgeBucket & { put(key: string, value: ArrayBuffer): Promise<unknown> };
  BUILD_ID?: string;
  NEXT_PUBLIC_SITE_URL?: string;
};

/**
 * Every revalidatePath ends here, so this is where the front Worker's stored
 * pages get dropped (src/lib/cloudflare/page-purge.ts) and, in the background,
 * rendered again and stored (page-warm.ts) so the first visitor does not wait
 * for a cold render. A failed purge must not fail the publish: the stored copy
 * then just refreshes on its next visit.
 */
const tagCache = doShardedTagCache({ baseShardSize: 12 });
/**
 * OPS-796: the tag write has a deadline too. A shard call that hangs is not an
 * error, so OpenNext's retry never runs and a save would wait for the Worker to
 * be cancelled. After 5 s the save goes on, the write keeps running through
 * ctx.waitUntil (it still lands when the shard answers), and one empty marker
 * named by its time is written to R2, counted as tagCacheWriteTimeouts24h on
 * /api/health. The purge and warm below run whether the write finished or not.
 */
const writeTags = withWriteDeadline(tagCache.writeTags.bind(tagCache), {
  keepAlive: (pending) => {
    try {
      getCloudflareContext().ctx.waitUntil(pending);
    } catch (err) {
      console.error("[tag-cache-deadline] keepAlive failed", err);
    }
  },
  onTimeout: () => {
    try {
      const { env, ctx } = getCloudflareContext();
      const bucket = (env as unknown as PurgeEnv).NEXT_INC_CACHE_R2_BUCKET;
      ctx.waitUntil(
        Promise.resolve(
          bucket.put(WRITE_TIMEOUT_PREFIX + new Date().toISOString(), new ArrayBuffer(0)),
        ).catch((err) => console.error("[tag-cache-deadline] write marker failed", err)),
      );
    } catch (err) {
      console.error("[tag-cache-deadline] write marker failed", err);
    }
  },
});
tagCache.writeTags = async (tags) => {
  await writeTags(tags);
  try {
    const { env: rawEnv, ctx } = getCloudflareContext();
    const env = rawEnv as unknown as PurgeEnv;
    if (!env.BUILD_ID || !env.NEXT_PUBLIC_SITE_URL) return;
    const buildId = env.BUILD_ID;
    const bucket = env.NEXT_INC_CACHE_R2_BUCKET;
    const keys = await purgeStoredPages({
      tags: tags.map((t) => (typeof t === "string" ? t : t.tag)),
      bucket,
      buildId,
      host: new URL(env.NEXT_PUBLIC_SITE_URL).host,
    });
    const render = getPageRenderer();
    if (keys.length && render) {
      ctx.waitUntil(
        warmStoredPages({ keys, render, bucket, buildId })
          .then((n) => console.log(`[page-warm] stored ${n} of ${keys.length} dropped pages`))
          .catch((err) => console.error("[page-warm] failed", err)),
      );
    }
  } catch (err) {
    console.error("[page-purge] failed", err);
  }
};

/**
 * OPS-755: one stuck tag cache shard held the lead form page for over 15 s on
 * 2026-12-21, because OpenNext awaits every shard read with no timeout. The
 * three read methods now answer as OpenNext does on an error after 2 s, and
 * skip the reads for 60 s after a hang (src/lib/cloudflare/tag-cache-deadline.ts).
 * Each absorbed hang leaves an empty marker object named by its time in R2,
 * counted as tagCacheTimeouts24h on /api/health. writeTags has its own deadline (OPS-796, above).
 */
withReadDeadline(tagCache, {
  onTimeout: () => {
    try {
      const { env, ctx } = getCloudflareContext();
      const bucket = (env as unknown as PurgeEnv).NEXT_INC_CACHE_R2_BUCKET;
      ctx.waitUntil(
        Promise.resolve(
          bucket.put(TIMEOUT_PREFIX + new Date().toISOString(), new ArrayBuffer(0)),
        ).catch((err) => console.error("[tag-cache-deadline] marker failed", err)),
      );
    } catch (err) {
      console.error("[tag-cache-deadline] marker failed", err);
    }
  },
});

/**
 * OpenNext → Cloudflare Workers build (docs/cloudflare-migration-plan.md).
 *
 * - R2 holds the ISR incremental cache (rendered HTML / RSC payloads).
 * - A Durable Object queue coalesces background revalidations.
 * - A sharded Durable Object tag cache backs revalidatePath/revalidateTag,
 *   which the admin's content actions call ~200 times.
 */
export default {
  ...defineCloudflareConfig({
    incrementalCache: r2IncrementalCache,
    queue: doQueue,
    tagCache,
    enableCacheInterception: true,
  }),
  // Turbopack output left the Sentry instrumentation hook pointing at a server
  // chunk OpenNext did not carry into the bundle ("Not found
  // server/chunks/[root-of-the-server]__….js"), so every request 500'd under
  // workerd. The Worker build uses webpack, which OpenNext traces reliably;
  // the Vercel build keeps Turbopack.
  buildCommand: "pnpm exec next build --webpack",
};
