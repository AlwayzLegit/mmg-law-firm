import { describe, expect, it, vi } from "vitest";

import { cachedPage, FRESH_SECONDS, isCacheableDocumentRequest, isShareable, pageCacheKey } from "./page-cache";

const PAGE = "https://www.mmg-lawfirm.com/practice-areas/car-accidents";
const ISR = "s-maxage=79167, stale-while-revalidate=2592000";

function memoryCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (key: string) => store.get(key)?.clone()),
    put: vi.fn(async (key: string, res: Response) => void store.set(key, res)),
  } as unknown as Cache & { store: Map<string, Response>; put: ReturnType<typeof vi.fn> };
}

const doc = (url = PAGE, headers: Record<string, string> = {}) =>
  new Request(url, { headers: { accept: "text/html", "sec-fetch-dest": "document", ...headers } });
const html = (body: string, cc = ISR, extra: Record<string, string> = {}) =>
  new Response(body, { headers: { "content-type": "text/html", "cache-control": cc, ...extra } });

describe("which requests use the page cache", () => {
  it("takes public document loads only", () => {
    expect(isCacheableDocumentRequest(doc())).toBe(true);
    expect(isCacheableDocumentRequest(new Request(PAGE, { headers: { accept: "text/html" } }))).toBe(true);
    // Crawlers (SemrushBot, Googlebot) send no fetch metadata and accept */*.
    expect(isCacheableDocumentRequest(new Request(PAGE, { headers: { accept: "*/*" } }))).toBe(true);
    expect(isCacheableDocumentRequest(new Request(PAGE))).toBe(true);
    expect(isCacheableDocumentRequest(doc(PAGE, { rsc: "1" }))).toBe(false);
    expect(isCacheableDocumentRequest(doc(`${PAGE}?_rsc=abc`))).toBe(false);
    expect(isCacheableDocumentRequest(doc(PAGE, { "sec-fetch-dest": "empty" }))).toBe(false);
    expect(isCacheableDocumentRequest(new Request(PAGE, { method: "POST", headers: { accept: "text/html" } }))).toBe(false);
  });

  it("never touches private routes, the API or signed-in admins", () => {
    for (const p of ["/admin", "/admin/leads", "/login", "/reset-password", "/auth/confirm", "/api/leads"])
      expect(isCacheableDocumentRequest(doc(`https://www.mmg-lawfirm.com${p}`))).toBe(false);
    expect(isCacheableDocumentRequest(doc(PAGE, { cookie: "sb-bpsf-auth-token=abc" }))).toBe(false);
    // Audit MMG-M12: the Better Auth session cookie counts too (prefix mmg, __Secure- over https).
    expect(isCacheableDocumentRequest(doc(PAGE, { cookie: "__Secure-mmg.session_token=abc" }))).toBe(false);
    expect(isCacheableDocumentRequest(doc(PAGE, { cookie: "_ga=GA1.1; mmg.session_token=abc" }))).toBe(false);
    expect(isCacheableDocumentRequest(doc(PAGE, { cookie: "_ga=GA1.1; theme=dark" }))).toBe(true);
  });

  it("shares one copy whatever the query string says (audit MMG-M11)", () => {
    expect(pageCacheKey(doc(`${PAGE}?utm_source=google&gclid=x`))).toBe(PAGE);
    // A made-up parameter must not make a new entry and a new render.
    expect(pageCacheKey(doc(`${PAGE}?x=1`))).toBe(PAGE);
    expect(pageCacheKey(doc(`${PAGE}?x=2&y=3#top`))).toBe(PAGE);
    expect(pageCacheKey(doc(`https://www.mmg-lawfirm.com/blog?page=2&utm_medium=cpc`))).toBe(
      "https://www.mmg-lawfirm.com/blog",
    );
    // The deploy version is still part of the key, and a visitor cannot set it.
    expect(pageCacheKey(doc(`${PAGE}?__deploy=old&x=1`), "v2")).toBe(`${PAGE}?__deploy=v2`);
    expect(pageCacheKey(doc(`${PAGE}?__deploy=old`))).toBe(PAGE);
  });

  it("stores only what Next marked shareable", () => {
    expect(isShareable(html("x"))).toBe(true);
    expect(isShareable(html("x", "private, no-cache, no-store, max-age=0, must-revalidate"))).toBe(false);
    expect(isShareable(html("x", ISR, { "set-cookie": "sb=1" }))).toBe(false);
    expect(isShareable(new Response("missing", { status: 404, headers: { "cache-control": ISR } }))).toBe(false);
    expect(isShareable(new Response("x"))).toBe(false);
  });
});

describe("cachedPage", () => {
  it("renders once, then serves the stored copy with Next's own headers", async () => {
    const cache = memoryCache();
    const pending: Promise<unknown>[] = [];
    const render = vi.fn(async () => html("v1"));
    let t = 1_000_000;

    const first = await cachedPage(doc(), cache, render, (p) => pending.push(p), () => t);
    expect(first.headers.get("x-edge-cache")).toBe("MISS");
    expect(await first.text()).toBe("v1");
    await Promise.all(pending);

    t += 5_000;
    const second = await cachedPage(doc(`${PAGE}?utm_source=x`), cache, render, (p) => pending.push(p), () => t);
    expect(second.headers.get("x-edge-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toBe(ISR);
    expect(second.headers.has("x-edge-stored-at")).toBe(false);
    expect(await second.text()).toBe("v1");
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("serves a stale copy and refreshes it in the background", async () => {
    const cache = memoryCache();
    const pending: Promise<unknown>[] = [];
    let version = 1;
    const render = vi.fn(async () => html(`v${version}`));
    let t = 1_000_000;
    await cachedPage(doc(), cache, render, (p) => pending.push(p), () => t);
    await Promise.all(pending.splice(0));

    version = 2;
    t += (FRESH_SECONDS + 1) * 1000;
    const stale = await cachedPage(doc(), cache, render, (p) => pending.push(p), () => t);
    expect(stale.headers.get("x-edge-cache")).toBe("STALE");
    expect(await stale.text()).toBe("v1");
    await Promise.all(pending.splice(0));

    const fresh = await cachedPage(doc(), cache, render, (p) => pending.push(p), () => t + 1000);
    expect(fresh.headers.get("x-edge-cache")).toBe("HIT");
    expect(await fresh.text()).toBe("v2");
  });

  it("never serves a page cached by an earlier deploy", async () => {
    // Its HTML points at the old build's /_next/static chunks, which the new
    // deploy removed: the page would load without working scripts.
    const cache = memoryCache();
    const pending: Promise<unknown>[] = [];
    let build = "a";
    const render = vi.fn(async () => html(`build-${build}`));
    const t = 1_000_000;
    await cachedPage(doc(), cache, render, (p) => pending.push(p), () => t, "deploy-a");
    await Promise.all(pending.splice(0));

    build = "b";
    const after = await cachedPage(doc(), cache, render, (p) => pending.push(p), () => t + 1000, "deploy-b");
    expect(after.headers.get("x-edge-cache")).toBe("MISS");
    expect(await after.text()).toBe("build-b");
    expect(pageCacheKey(doc(), "deploy-b")).not.toBe(pageCacheKey(doc(), "deploy-a"));
  });

  it("passes dynamic pages and errors through without storing them", async () => {
    const cache = memoryCache();
    const dynamic = await cachedPage(doc(), cache, async () => html("d", "private, no-store"), () => {});
    expect(dynamic.headers.has("x-edge-cache")).toBe(false);
    await cachedPage(doc(), cache, async () => new Response("boom", { status: 500 }), () => {});
    expect(cache.put).not.toHaveBeenCalled();
  });
});
