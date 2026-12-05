import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const supabaseCalls: string[] = [];
const bucketApi = {
  upload: vi.fn(async (key: string, _body: unknown, opts: unknown) => {
    supabaseCalls.push(`upload ${key} ${JSON.stringify(opts)}`);
    return { error: null };
  }),
  list: vi.fn(async (_path: string, opts: unknown) => {
    supabaseCalls.push(`list ${JSON.stringify(opts)}`);
    return {
      data: [
        { name: ".emptyFolderPlaceholder" },
        {
          name: "a.png",
          created_at: "2026-01-02T00:00:00Z",
          metadata: { size: 5, eTag: '"x"' },
        },
      ],
      error: null,
    };
  }),
  remove: vi.fn(async (keys: string[]) => {
    supabaseCalls.push(`remove ${keys.join(",")}`);
    return { error: { message: "boom" } };
  }),
  getPublicUrl: vi.fn((key: string) => ({
    data: {
      publicUrl: `https://p.supabase.co/storage/v1/object/public/media/${key}`,
    },
  })),
};
vi.mock("@/lib/supabase/admin", () => ({
  getServiceSupabase: () => ({
    storage: {
      from: (b: string) => {
        supabaseCalls.push(`from ${b}`);
        return bucketApi;
      },
    },
  }),
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({ env: {} }),
}));

import {
  createR2Store,
  getMediaStore,
  r2Key,
  storageProvider,
  type R2Like,
  type R2ObjectLike,
} from "@/lib/storage/provider";

/** A fake R2 bucket: put with onlyIf etagDoesNotMatch "*" answers null when the key exists. */
function fakeBucket() {
  const objects = new Map<string, R2ObjectLike & { bytes: ArrayBuffer }>();
  let tick = 0;
  const bucket: R2Like = {
    async put(key, value, options) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key))
        return null;
      const bytes =
        value instanceof ArrayBuffer
          ? value
          : (value as Uint8Array).slice().buffer;
      const o = {
        key,
        size: bytes.byteLength,
        etag: `etag-${key}`,
        uploaded: new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)),
        httpMetadata: options?.httpMetadata,
        bytes,
      };
      objects.set(key, o);
      return o;
    },
    async get(key) {
      const o = objects.get(key);
      return o ? { ...o, body: null } : null;
    },
    async head(key) {
      return objects.get(key) ?? null;
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list({ prefix = "", delimiter } = {}) {
      const out = [...objects.values()].filter((o) => {
        if (!o.key.startsWith(prefix)) return false;
        return delimiter
          ? !o.key.slice(prefix.length).includes(delimiter)
          : true;
      });
      return { objects: out, truncated: false };
    },
  };
  return { bucket, objects };
}

beforeEach(() => {
  supabaseCalls.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("STORAGE_PROVIDER", () => {
  it("is supabase unless the value is exactly r2", () => {
    expect(storageProvider()).toBe("supabase");
    for (const v of ["", "R2", "r2 ", "true", "1", "supabase"]) {
      vi.stubEnv("STORAGE_PROVIDER", v);
      expect(storageProvider()).toBe("supabase");
    }
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    expect(storageProvider()).toBe("r2");
  });

  it("the default store makes the same supabase storage calls the callers made before", async () => {
    const store = getMediaStore();
    expect(
      await store.put("media", "k.png", new Uint8Array([1]), "image/png", {
        upsert: false,
      }),
    ).toEqual({ error: null });
    expect(supabaseCalls).toEqual([
      "from media",
      `upload k.png ${JSON.stringify({ contentType: "image/png", upsert: false })}`,
    ]);

    supabaseCalls.length = 0;
    await store.put(
      "attorney-headshots",
      "s/1.jpg",
      new Uint8Array([1]),
      "image/jpeg",
      { upsert: false, cacheControl: "3600" },
    );
    expect(supabaseCalls[0]).toBe("from attorney-headshots");
    expect(supabaseCalls[1]).toContain('"cacheControl":"3600"');

    const listed = await store.list("media", {
      limit: 10,
      offset: 2,
      order: "newest",
    });
    expect(supabaseCalls.at(-1)).toBe(
      `list ${JSON.stringify({ limit: 10, offset: 2, sortBy: { column: "created_at", order: "desc" } })}`,
    );
    expect(listed.files).toEqual([
      {
        name: "a.png",
        size: 5,
        createdAt: "2026-01-02T00:00:00Z",
        etag: '"x"',
      },
    ]);

    expect(await store.remove("media", ["a.png"])).toEqual({ error: "boom" });
    expect(store.publicUrl("media", "a b.png")).toBe(
      "https://p.supabase.co/storage/v1/object/public/media/a b.png",
    );
  });

  it("with r2 selected and no MEDIA binding every call fails loudly, naming wrangler.jsonc", async () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    const res = await getMediaStore().put(
      "media",
      "k.png",
      new Uint8Array([1]),
      "image/png",
      { upsert: false },
    );
    expect(res.error).toMatch(/MEDIA.*wrangler\.jsonc/);
    expect(
      (
        await getMediaStore().list("media", {
          limit: 1,
          offset: 0,
          order: "newest",
        })
      ).error,
    ).toMatch(/wrangler\.jsonc/);
    expect(supabaseCalls).toEqual([]);
  });
});

describe("the R2 adapter", () => {
  it("keys: media as is, other buckets prefixed", () => {
    expect(r2Key("media", "a.png")).toBe("a.png");
    expect(r2Key("attorney-headshots", "s/1.jpg")).toBe(
      "attorney-headshots/s/1.jpg",
    );
  });

  it("put stores bytes with the content type; upsert false refuses an existing key", async () => {
    const { bucket, objects } = fakeBucket();
    const store = createR2Store(async () => bucket);
    expect(
      await store.put(
        "media",
        "a.png",
        new Uint8Array([1, 2, 3]),
        "image/png",
        { upsert: false },
      ),
    ).toEqual({ error: null });
    expect(objects.get("a.png")?.httpMetadata?.contentType).toBe("image/png");
    expect(objects.get("a.png")?.size).toBe(3);
    expect(
      (
        await store.put("media", "a.png", new Uint8Array([9]), "image/png", {
          upsert: false,
        })
      ).error,
    ).toBe("The resource already exists");
    expect(objects.get("a.png")?.size).toBe(3);
    expect(
      await store.put("media", "a.png", new Uint8Array([9]), "image/png", {
        upsert: true,
      }),
    ).toEqual({ error: null });
    expect(objects.get("a.png")?.size).toBe(1);
    expect(
      await store.put(
        "attorney-headshots",
        "s/1.jpg",
        new Blob([new Uint8Array([1, 2])]),
        "image/jpeg",
        { upsert: false },
      ),
    ).toEqual({ error: null });
    expect(objects.has("attorney-headshots/s/1.jpg")).toBe(true);
  });

  it("list returns the media library only, newest first, with limit and offset", async () => {
    const { bucket } = fakeBucket();
    const store = createR2Store(async () => bucket);
    for (const k of ["one.png", "two.png", "three.png"])
      await store.put("media", k, new Uint8Array([1]), "image/png", {
        upsert: false,
      });
    await store.put(
      "attorney-headshots",
      "s/1.jpg",
      new Uint8Array([1]),
      "image/jpeg",
      { upsert: false },
    );

    const newest = await store.list("media", {
      limit: 10,
      offset: 0,
      order: "newest",
    });
    expect(newest.files.map((f) => f.name)).toEqual([
      "three.png",
      "two.png",
      "one.png",
    ]);
    expect(
      (
        await store.list("media", { limit: 1, offset: 1, order: "newest" })
      ).files.map((f) => f.name),
    ).toEqual(["two.png"]);
    expect(
      (
        await store.list("media", { limit: 10, offset: 0, order: "oldest" })
      ).files.map((f) => f.name),
    ).toEqual(["one.png", "two.png", "three.png"]);
    expect(
      (
        await store.list("attorney-headshots", {
          limit: 10,
          offset: 0,
          order: "newest",
        })
      ).files.map((f) => f.name),
    ).toEqual([]);
  });

  it("head and remove", async () => {
    const { bucket, objects } = fakeBucket();
    const store = createR2Store(async () => bucket);
    await store.put("media", "a.png", new Uint8Array([1, 2]), "image/png", {
      upsert: false,
    });
    expect((await store.head("media", "a.png")).file).toMatchObject({
      name: "a.png",
      size: 2,
    });
    expect(await store.head("media", "missing.png")).toEqual({
      file: null,
      error: null,
    });
    expect(await store.remove("media", ["a.png"])).toEqual({ error: null });
    expect(objects.size).toBe(0);
    expect(await store.remove("media", [])).toEqual({ error: null });
  });

  it("publicUrl is the site's own /media path, each segment encoded", () => {
    const store = createR2Store(async () => fakeBucket().bucket);
    expect(store.publicUrl("media", "a b.png")).toBe("/media/a%20b.png");
    expect(store.publicUrl("attorney-headshots", "mihran/1 2.jpg")).toBe(
      "/media/attorney-headshots/mihran/1%202.jpg",
    );
  });
});
