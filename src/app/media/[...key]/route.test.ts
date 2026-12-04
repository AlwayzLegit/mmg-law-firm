import { afterEach, describe, expect, it, vi } from "vitest";

import type { R2Like, R2BodyLike } from "@/lib/storage/provider";

let binding: R2Like | null = null;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: binding ? { MEDIA: binding } : {},
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getServiceSupabase: () => {
    throw new Error("supabase must not be touched");
  },
}));

import { GET, HEAD } from "./route";

const obj = (over: Partial<R2BodyLike> = {}): R2BodyLike => ({
  key: "a.png",
  size: 3,
  etag: "abc",
  uploaded: new Date(0),
  httpMetadata: { contentType: "image/png" },
  body: new Response("png").body,
  ...over,
});

function bucketWith(o: R2BodyLike | null): R2Like {
  const unused = async () => {
    throw new Error("unused");
  };
  return {
    get: vi.fn(async () => o),
    head: vi.fn(async () => (o ? { ...o, body: undefined } : null)),
    put: unused as R2Like["put"],
    delete: unused as R2Like["delete"],
    list: unused as R2Like["list"],
  };
}

const req = (path: string, init?: RequestInit) =>
  new Request(`https://site.test${path}`, init);

afterEach(() => {
  binding = null;
  vi.unstubAllEnvs();
});

describe("GET /media/[key]", () => {
  it("answers 404 with the default provider and touches nothing", async () => {
    binding = bucketWith(obj());
    const res = await GET(req("/media/a.png"));
    expect(res.status).toBe(404);
    expect(binding.get).not.toHaveBeenCalled();
  });

  it("answers 200 with the stored type, an ETag and cache headers", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    binding = bucketWith(obj());
    const res = await GET(req("/media/a.png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("etag")).toBe('"abc"');
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(res.headers.get("content-length")).toBe("3");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(await res.text()).toBe("png");
    expect(binding.get).toHaveBeenCalledWith("a.png");
  });

  it("reads a prefixed key as one R2 key", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    binding = bucketWith(obj());
    await GET(req("/media/attorney-headshots/mihran/1%202.jpg"));
    expect(binding.get).toHaveBeenCalledWith(
      "attorney-headshots/mihran/1 2.jpg",
    );
  });

  it("answers 304 when If-None-Match holds the ETag", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    binding = bucketWith(obj());
    const res = await GET(
      req("/media/a.png", { headers: { "if-none-match": '"abc"' } }),
    );
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe('"abc"');
  });

  it("answers 404 for a missing key without a 500", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    binding = bucketWith(null);
    expect((await GET(req("/media/does-not-exist.png"))).status).toBe(404);
  });

  it("answers 400 for a key that is not safe", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    binding = bucketWith(obj());
    // The URL parser itself resolves "." and ".." (and their %2e forms) before the
    // handler runs, so "/media/.." arrives as "/", which is not a media key.
    expect((await GET(req("/media/.."))).status).toBe(400);
    expect((await GET(req("/media/a%5Cb.png"))).status).toBe(400);
    expect((await GET(req("/media/a%2Fb.png"))).status).toBe(400);
    expect((await GET(req("/media/a//b.png"))).status).toBe(400);
    expect(binding.get).not.toHaveBeenCalled();
    // The path a client sends with an encoded dot segment reads as the resolved path.
    await GET(req("/media/a/%2e%2e/b.png"));
    expect(binding.get).toHaveBeenCalledWith("b.png");
  });

  it("serves an object that is not an image as an octet stream", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    binding = bucketWith(obj({ httpMetadata: { contentType: "text/html" } }));
    expect((await GET(req("/media/a.png"))).headers.get("content-type")).toBe(
      "application/octet-stream",
    );
  });

  it("answers 500 when r2 is selected and the MEDIA binding is missing", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    expect((await GET(req("/media/a.png"))).status).toBe(500);
  });
});

describe("HEAD /media/[key]", () => {
  it("answers the headers without a body", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    binding = bucketWith(obj());
    const res = await HEAD(req("/media/a.png", { method: "HEAD" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('"abc"');
    expect(await res.text()).toBe("");
    expect(binding.head).toHaveBeenCalledWith("a.png");
  });
});
