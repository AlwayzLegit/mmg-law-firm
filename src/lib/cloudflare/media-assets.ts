/**
 * Lets the image optimizer read /media/ files from R2 (OPS-367).
 *
 * OpenNext's /_next/image fetches every local image (a src starting with "/")
 * through env.ASSETS, the Worker's static files. With STORAGE_PROVIDER=r2 the
 * site's stored images (blog heroes, headshots) are served at /media/<key> by a
 * route that reads the MEDIA bucket, so ASSETS has no such file and the
 * optimizer answered 404 "upstream response is invalid" for every one of them.
 *
 * withMediaAssets() gives the handler an ASSETS whose fetch answers a /media/
 * path from MEDIA (images only, the same key rules as the route) and passes
 * every other path to the real ASSETS. Without a MEDIA binding the env is
 * returned as it is.
 *
 * Kept out of cloudflare/worker.ts (which imports generated output) so it
 * can be unit-tested.
 */
import { keyFromPath } from "../storage/key";

export type AssetsLike = { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };

export type MediaBucketLike = {
  get(key: string): Promise<{
    body: ReadableStream | null;
    size: number;
    etag: string;
    httpMetadata?: { contentType?: string };
  } | null>;
};

type WithAssets = { ASSETS?: AssetsLike; MEDIA?: MediaBucketLike };

function pathOf(input: RequestInfo | URL): string | null {
  try {
    if (input instanceof URL) return input.pathname;
    if (typeof input === "string") return new URL(input, "https://local.invalid").pathname;
    return new URL(input.url).pathname;
  } catch {
    return null;
  }
}

/** A Response for one /media/ object, or null when the path is not a /media/ path. */
export async function mediaResponse(bucket: MediaBucketLike, input: RequestInfo | URL): Promise<Response | null> {
  const path = pathOf(input);
  if (path === null || !path.startsWith("/media/")) return null;
  const key = keyFromPath(path);
  if (key === null) return new Response("Bad request", { status: 400 });
  const obj = await bucket.get(key);
  const type = obj?.httpMetadata?.contentType ?? "";
  if (!obj || !obj.body || !type.startsWith("image/")) return new Response("Not found", { status: 404 });
  return new Response(obj.body, {
    status: 200,
    headers: { "Content-Type": type, "Content-Length": String(obj.size), ETag: `"${obj.etag}"` },
  });
}

export function withMediaAssets<E extends WithAssets>(env: E): E {
  const bucket = env.MEDIA;
  const assets = env.ASSETS;
  if (!bucket || !assets) return env;
  const wrapped: AssetsLike = {
    async fetch(input, init) {
      const res = await mediaResponse(bucket, input);
      return res ?? assets.fetch(input, init);
    },
  };
  return { ...env, ASSETS: wrapped };
}
