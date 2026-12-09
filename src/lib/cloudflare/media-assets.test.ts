import { describe, expect, it, vi } from "vitest";

import { mediaResponse, withMediaAssets, type MediaBucketLike } from "./media-assets";

function bucket(objects: Record<string, { type: string; bytes: string }>): MediaBucketLike & { get: ReturnType<typeof vi.fn> } {
  return {
    get: vi.fn(async (key: string) => {
      const o = objects[key];
      if (!o) return null;
      return {
        body: new Response(o.bytes).body,
        size: o.bytes.length,
        etag: "abc",
        httpMetadata: { contentType: o.type },
      };
    }),
  };
}

const site = "https://www.mmg-lawfirm.com";

describe("media assets for the image optimizer (OPS-367)", () => {
  it("answers a /media/ image from the bucket", async () => {
    const b = bucket({ "hero one.webp": { type: "image/webp", bytes: "RIFF" } });
    const res = await mediaResponse(b, `${site}/media/hero%20one.webp`);
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toBe("image/webp");
    expect(await res?.text()).toBe("RIFF");
    expect(b.get).toHaveBeenCalledWith("hero one.webp");
  });

  it("reads headshot keys with their folder, from a Request or a URL too", async () => {
    const b = bucket({ "attorney-headshots/mihran/1.jpg": { type: "image/jpeg", bytes: "JPG" } });
    expect((await mediaResponse(b, new Request(`${site}/media/attorney-headshots/mihran/1.jpg`)))?.status).toBe(200);
    expect((await mediaResponse(b, new URL(`${site}/media/attorney-headshots/mihran/1.jpg`)))?.status).toBe(200);
  });

  it("404s a missing file and anything that is not an image", async () => {
    const b = bucket({ "page.html": { type: "text/html", bytes: "<script>" } });
    expect((await mediaResponse(b, `${site}/media/nope.webp`))?.status).toBe(404);
    expect((await mediaResponse(b, `${site}/media/page.html`))?.status).toBe(404);
  });

  it("refuses an unsafe key and leaves other paths alone", async () => {
    const b = bucket({});
    expect((await mediaResponse(b, `${site}/media/a%5Cb.webp`))?.status).toBe(400);
    expect(await mediaResponse(b, `${site}/v3/photos/hero.webp`)).toBeNull();
    expect(b.get).not.toHaveBeenCalled();
  });

  it("wraps ASSETS: /media/ from the bucket, every other path from the real ASSETS", async () => {
    const assets = { fetch: vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async () => new Response("static", { status: 200 })) };
    const b = bucket({ "x.png": { type: "image/png", bytes: "PNG" } });
    const env = withMediaAssets({ ASSETS: assets, MEDIA: b, OTHER: "kept" });
    expect(env.OTHER).toBe("kept");
    expect(await (await env.ASSETS!.fetch(`${site}/media/x.png`)).text()).toBe("PNG");
    expect(assets.fetch).not.toHaveBeenCalled();
    expect(await (await env.ASSETS!.fetch(`${site}/v3/logo.svg`)).text()).toBe("static");
    expect(assets.fetch).toHaveBeenCalledTimes(1);
  });

  it("returns the env unchanged without a MEDIA binding (Supabase storage)", () => {
    const env = { ASSETS: { fetch: vi.fn() } };
    expect(withMediaAssets(env)).toBe(env);
  });
});
