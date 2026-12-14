import { NextResponse, type NextRequest } from "next/server";

import {
  findConversionRows,
  renderConversionCsv,
} from "@/lib/ads/conversion-feed";
import { ADS_FEED_USERNAME, checkFeedAuth } from "@/lib/ads/feed-auth";
import { isServiceDataConfigured } from "@/lib/db/configured";
import { parseClientIp } from "@/lib/leads/intake";
import { checkRateLimit } from "@/lib/rate-limit";
import { getServiceSupabase } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Google Ads fetches a few times a day. This only slows down password guessing.
const REQUESTS_PER_HOUR = 60;

const NO_STORE = { "cache-control": "no-store", "x-robots-tag": "noindex" };

function refuse(status: number, error: string, extra?: Record<string, string>) {
  return NextResponse.json(
    { ok: false, error },
    { status, headers: { ...NO_STORE, ...(extra ?? {}) } },
  );
}

/**
 * GET /api/ads/conversions.csv: the Google Ads lead feed
 * (src/lib/ads/conversion-feed.ts). HTTP Basic, user "google-ads", password
 * the Worker secret ADS_FEED_PASSWORD; off (503) until that secret is set.
 * It only reads. The log line holds a count and nothing of a visitor.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ip = parseClientIp(
    request.headers.get("x-forwarded-for"),
    request.headers.get("x-real-ip"),
    request.headers.get("cf-connecting-ip"),
  );
  const limit = await checkRateLimit(`ads-feed:${ip}`, REQUESTS_PER_HOUR);
  if (!limit.allowed) {
    return refuse(429, "rate-limited", {
      "retry-after": String(limit.retryAfterSeconds),
    });
  }

  const auth = checkFeedAuth(request.headers.get("authorization"));
  if (!auth.ok) {
    return refuse(
      auth.status,
      auth.error,
      auth.status === 401
        ? {
            "www-authenticate": `Basic realm="${ADS_FEED_USERNAME}", charset="UTF-8"`,
          }
        : undefined,
    );
  }

  if (!isServiceDataConfigured()) return refuse(503, "no-data-store");

  let csv: string;
  let count: number;
  try {
    const rows = await findConversionRows(getServiceSupabase());
    count = rows.length;
    csv = renderConversionCsv(rows);
  } catch {
    // No message: a database error can carry a row.
    console.error("[ads-feed] query failed");
    return refuse(502, "query-failed");
  }

  console.info(`[ads-feed] served ${count} rows`);
  return new Response(csv, {
    status: 200,
    headers: {
      ...NO_STORE,
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'inline; filename="conversions.csv"',
    },
  });
}
