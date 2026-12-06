/**
 * Edge cache for public HTML documents on the Cloudflare Worker.
 *
 * Worker responses never enter Cloudflare's CDN cache, so every page view ran
 * the proxy (Supabase redirect lookup + session check), read the page from R2
 * and checked the Durable Object tag cache: 0.7–1.4 s to first byte against
 * 0.2–0.45 s for the same build on Vercel's CDN. The Cache API stores the
 * finished document per data center instead.
 *
 * Freshness: a stored page is served as-is for FRESH_SECONDS, then served
 * stale (for up to STORE_SECONDS) while one background request re-renders it.
 * Publishes and admin edits drop the stored copy (page-purge.ts), so they reach
 * visitors within FRESH_SECONDS.
 *
 * Only what Next itself marks shareable is stored: a 200 with `s-maxage`, no
 * `private`/`no-store`, no Set-Cookie. Dynamic routes (/login, /admin, search)
 * send `private, no-store` and pass straight through.
 */
// Relative, not "@/": cloudflare/worker.ts is bundled by wrangler, not Next.
import { isPrivateAnalyticsPath } from "../analytics/private-routes";
import { hasAdminSessionCookie } from "../auth/session-cookies";

export const FRESH_SECONDS = 60;
export const STORE_SECONDS = 86_400;

const STORED_AT = "x-edge-stored-at";
const ORIGINAL_CC = "x-edge-cache-control";

/**
 * A top-level public page load: not an RSC/prefetch fetch (those vary on
 * router headers the Cache API ignores), not a private route, and not a
 * signed-in admin (whose session cookie the proxy refreshes; either sign-in,
 * Supabase or Better Auth, see ../auth/session-cookies.ts).
 *
 * Crawlers count: Semrush, and likely Googlebot, send an any-type Accept
 * header and no fetch metadata, and Next serves them the same HTML. Requiring
 * `text/html` sent every crawl request through the full render instead
 * (Semrush's Nov 2 audit timed 85 pages over 3 s); only a browser's own
 * sub-resource fetches, which do carry `Sec-Fetch-Dest`, are excluded.
 */
export function isCacheableDocumentRequest(request: Request): boolean {
  if (request.method !== "GET") return false;
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/_next/")) return false;
  if (isPrivateAnalyticsPath(url.pathname)) return false;
  if (url.searchParams.has("_rsc")) return false;
  const h = request.headers;
  if (h.has("rsc") || h.has("next-router-prefetch") || h.has("next-router-state-tree")) return false;
  const dest = h.get("sec-fetch-dest");
  if (dest && dest !== "document") return false;
  if (hasAdminSessionCookie(h.get("cookie"))) return false;
  return true;
}

/**
 * Cache key: the URL without its query string, plus the deployed Worker
 * version. A page from an earlier deploy references that build's /_next/static
 * chunks, which the next deploy removes; serving it (even stale, while it
 * refreshes) would load a page whose scripts 404 and whose lead form never
 * hydrates.
 *
 * Audit MMG-M11: every parameter is dropped, not only the known ad-click ones.
 * Only a response Next marks shareable (s-maxage) is ever stored, and Next
 * marks a page that way only when it does not read the query string, so
 * /?x=1 and /?x=2 are the same document as /. Keeping unknown parameters in
 * the key let anyone force a full render, with its database reads, and a new
 * stored object per made-up parameter. A page that does read its query is sent
 * private and passes through unstored, rendered from the real request.
 */
export function pageCacheKey(request: Request, version = ""): string {
  const url = new URL(request.url);
  url.search = "";
  if (version) url.searchParams.set("__deploy", version);
  url.hash = "";
  return url.toString();
}

/** Whether Next marked this response as shareable between visitors. */
export function isShareable(res: Response): boolean {
  if (res.status !== 200 || res.headers.has("set-cookie")) return false;
  const cc = res.headers.get("cache-control")?.toLowerCase() ?? "";
  if (/\b(private|no-store|no-cache)\b/.test(cc)) return false;
  return /\bs-maxage=\d+/.test(cc);
}

/** Mark a shareable response for the store: when it was stored, and Next's own cache-control kept aside. */
export function toStored(res: Response, now: number): Response {
  const stored = new Response(res.body, res);
  stored.headers.set(ORIGINAL_CC, res.headers.get("cache-control") ?? "");
  stored.headers.set(STORED_AT, String(now));
  stored.headers.set("cache-control", `public, max-age=${STORE_SECONDS}`);
  return stored;
}

function fromStored(res: Response, status: "HIT" | "STALE"): Response {
  const out = new Response(res.body, res);
  out.headers.set("cache-control", res.headers.get(ORIGINAL_CC) ?? "");
  out.headers.delete(ORIGINAL_CC);
  out.headers.delete(STORED_AT);
  out.headers.set("x-edge-cache", status);
  return out;
}

/** The part of the Cache API the page cache uses (caches.default, or the front Worker's tiered store). */
export type PageStore = Pick<Cache, "match" | "put">;

/**
 * Serve a public document from `cache` when present (refreshing it in the
 * background once older than FRESH_SECONDS); otherwise render it with
 * `render` and store it if Next marked it shareable.
 */
export async function cachedPage(
  request: Request,
  cache: PageStore,
  render: (request: Request) => Promise<Response>,
  waitUntil: (p: Promise<unknown>) => void,
  now: () => number = Date.now,
  version = "",
): Promise<Response> {
  const key = pageCacheKey(request, version);
  const store = async (res: Response) => {
    if (isShareable(res)) await cache.put(key, toStored(res, now()));
  };

  const hit = await cache.match(key);
  if (hit) {
    const age = (now() - Number(hit.headers.get(STORED_AT) ?? 0)) / 1000;
    if (age <= FRESH_SECONDS) return fromStored(hit, "HIT");
    // A Request whose body was never read can be reused for the refresh.
    waitUntil(render(request.clone()).then(store).catch(() => {}));
    return fromStored(hit, "STALE");
  }

  const res = await render(request);
  if (!isShareable(res)) return res;
  const out = new Response(res.body, res);
  out.headers.set("x-edge-cache", "MISS");
  waitUntil(store(out.clone()).catch(() => {}));
  return out;
}
