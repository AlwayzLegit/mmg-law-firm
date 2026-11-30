import "server-only";

import { keyFromPath } from "@/lib/storage/key";
import {
  mediaBinding,
  storageProvider,
  type R2Like,
} from "@/lib/storage/provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET and HEAD /media/[key] — public media served by the site itself
 * (OPS-465, STORAGE_PROVIDER=r2). With the default provider this answers 404
 * and touches nothing, so nothing changes live until part C flips the switch.
 *
 * The key is the object's R2 key: a flat name for the "media" library, or
 * "attorney-headshots/slug/123.jpg" for headshots. It is read from the URL
 * path and decoded exactly once.
 *
 * Cache: one hour with an ETag, the same freshness Supabase's public bucket
 * gave. Not immutable: the admin can re-import an image under the same name.
 * The file is served from the site's own origin, so an uploaded SVG must not be
 * able to run script here: nosniff, a CSP that allows no script, and sandbox.
 */
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
} as const;

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { "Cache-Control": "no-store", ...SECURITY_HEADERS },
  });
}

async function serve(req: Request, head: boolean): Promise<Response> {
  if (storageProvider() !== "r2") return notFound();

  const key = keyFromPath(new URL(req.url).pathname);
  if (key === null) {
    return new Response("Bad request", {
      status: 400,
      headers: { "Cache-Control": "no-store", ...SECURITY_HEADERS },
    });
  }

  let bucket: R2Like;
  try {
    bucket = await mediaBinding();
  } catch {
    return new Response("Media storage is not available.", {
      status: 500,
      headers: { "Cache-Control": "no-store", ...SECURITY_HEADERS },
    });
  }

  try {
    const obj = head ? await bucket.head(key) : await bucket.get(key);
    if (!obj) return notFound();

    const etag = `"${obj.etag}"`;
    const headers = new Headers(SECURITY_HEADERS);
    const type = obj.httpMetadata?.contentType ?? "";
    headers.set(
      "Content-Type",
      type.startsWith("image/") ? type : "application/octet-stream",
    );
    headers.set("ETag", etag);
    headers.set("Cache-Control", "public, max-age=3600");
    headers.set("Content-Length", String(obj.size));

    const inm = req.headers.get("if-none-match");
    if (
      inm &&
      inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)
    ) {
      headers.delete("Content-Length");
      return new Response(null, { status: 304, headers });
    }
    const body = head
      ? null
      : ((obj as { body?: ReadableStream | null }).body ?? null);
    return new Response(body, { status: 200, headers });
  } catch {
    return new Response("Media storage failed.", {
      status: 500,
      headers: { "Cache-Control": "no-store", ...SECURITY_HEADERS },
    });
  }
}

export async function GET(req: Request): Promise<Response> {
  return serve(req, false);
}

export async function HEAD(req: Request): Promise<Response> {
  return serve(req, true);
}
