import { NextResponse, type NextRequest } from "next/server";
import { revalidatePath, revalidateTag } from "next/cache";

import { safeEqual } from "@/lib/api/auth";
import { env } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * On-demand revalidation hook. Authorize with REVALIDATE_SECRET in the
 * `x-revalidate-secret` header. Body shape:
 *   { paths?: string[], tags?: string[] }
 *
 * Audit MMG-M16: send the secret in the header. A `?secret=` query string is
 * still accepted for now, because a caller outside this repository may use it,
 * but it is deprecated: secrets in URLs land in access logs, browser history
 * and analytics referrers (the cron routes dropped it for that reason,
 * src/lib/cron/auth.ts). The header wins when both are sent, each use of the
 * query string logs one line (never the value), and the compare is constant
 * time. Remove the query string once that line stops appearing in the logs.
 *
 * Next.js 16 requires a cacheLife profile arg to revalidateTag. We use 'max'
 * since our content is infrequent and stale-while-revalidate is fine.
 */
export async function POST(request: NextRequest) {
  const fromHeader = request.headers.get("x-revalidate-secret") ?? "";
  const fromQuery = fromHeader
    ? ""
    : (new URL(request.url).searchParams.get("secret") ?? "");
  const provided = fromHeader || fromQuery;

  if (
    !env.REVALIDATE_SECRET ||
    !provided ||
    !safeEqual(provided, env.REVALIDATE_SECRET)
  ) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      {
        status: 401,
      },
    );
  }

  if (fromQuery) {
    console.warn(
      "[revalidate] deprecated: the secret came in the query string; send it in the x-revalidate-secret header",
    );
  }

  let body: { paths?: string[]; tags?: string[] };
  try {
    body = (await request.json()) as { paths?: string[]; tags?: string[] };
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid-json" },
      { status: 400 },
    );
  }

  const revalidatedPaths: string[] = [];
  const revalidatedTags: string[] = [];

  for (const path of body.paths ?? []) {
    if (typeof path === "string" && path.startsWith("/")) {
      revalidatePath(path);
      revalidatedPaths.push(path);
      if (path === "/sitemap.xml") {
        for (const group of [
          "car-accidents",
          "truck-accidents",
          "motorcycle-accidents",
          "other",
        ]) {
          const child = `/sitemaps/${group}.xml`;
          revalidatePath(child);
          revalidatedPaths.push(child);
        }
      }
    }
  }
  for (const tag of body.tags ?? []) {
    if (typeof tag === "string") {
      // Next.js 16 requires a cacheLife arg on revalidateTag.
      revalidateTag(tag, "max");
      revalidatedTags.push(tag);
    }
  }

  return NextResponse.json({
    ok: true,
    revalidatedPaths,
    revalidatedTags,
  });
}
