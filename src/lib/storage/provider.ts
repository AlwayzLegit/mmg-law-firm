import "server-only";

import { getServiceSupabase } from "@/lib/supabase/admin";

/**
 * Storage provider switch (OPS-465, part 4A of OPS-366, part of OPS-353).
 *
 *   STORAGE_PROVIDER unset or anything but "r2"   Supabase Storage. Every call
 *       below wraps the exact supabase-js storage call the callers made before
 *       this file existed, with the same arguments. This is production and
 *       staging today.
 *   STORAGE_PROVIDER=r2   files live in the R2 bucket behind the Worker binding
 *       MEDIA and are served by the site itself at /media/[key]. The binding is
 *       added to wrangler.jsonc by part C (OPS-467), not here: with the
 *       variable set but no binding every call fails loudly with a message that
 *       names wrangler.jsonc.
 *
 * Buckets. Supabase had two public buckets: "media" (flat keys) and
 * "attorney-headshots" (keys like "slug/123.jpg"). R2 has one bucket here, so
 * "media" keys are stored as they are and every other bucket's keys get its
 * name as a prefix ("attorney-headshots/slug/123.jpg"). The copy of the safety
 * export into the staging bucket (OPS-466) must use the same layout.
 */
export type StorageProvider = "supabase" | "r2";

export const MEDIA_BUCKET = "media";
export const HEADSHOT_BUCKET = "attorney-headshots";

export function storageProvider(): StorageProvider {
  return process.env.STORAGE_PROVIDER === "r2" ? "r2" : "supabase";
}

/** One stored file, in the shape the callers need. */
export type StoredFile = {
  name: string;
  size: number | null;
  createdAt: string | null;
  etag: string | null;
};

export type PutOptions = { upsert: boolean; cacheControl?: string };
export type PutBody = Uint8Array | ArrayBuffer | Blob;

export type MediaStore = {
  /** Resolves to an error message, or null when stored. */
  put(
    bucket: string,
    key: string,
    body: PutBody,
    contentType: string,
    options: PutOptions,
  ): Promise<{ error: string | null }>;
  /** Top-level files of a bucket ("media" has no folders), newest or oldest first. */
  list(
    bucket: string,
    options: { limit: number; offset: number; order: "newest" | "oldest" },
  ): Promise<{ files: StoredFile[]; error: string | null }>;
  /** One file by exact name; file is null when it does not exist. */
  head(
    bucket: string,
    key: string,
  ): Promise<{ file: StoredFile | null; error: string | null }>;
  remove(bucket: string, keys: string[]): Promise<{ error: string | null }>;
  /** Public URL, synchronous: the Supabase URL, or the site's own /media/ path. */
  publicUrl(bucket: string, key: string): string;
};

// ---- Supabase adapter: today's calls, unchanged ---------------------------------------------

function supabaseStore(): MediaStore {
  return {
    async put(bucket, key, body, contentType, options) {
      const { error } = await getServiceSupabase()
        .storage.from(bucket)
        .upload(key, body as Blob | Uint8Array | ArrayBuffer, {
          contentType,
          upsert: options.upsert,
          ...(options.cacheControl
            ? { cacheControl: options.cacheControl }
            : {}),
        });
      return { error: error ? error.message : null };
    },
    async list(bucket, { limit, offset, order }) {
      const { data, error } = await getServiceSupabase()
        .storage.from(bucket)
        .list("", {
          limit,
          offset,
          sortBy: {
            column: "created_at",
            order: order === "newest" ? "desc" : "asc",
          },
        });
      if (error) return { files: [], error: error.message };
      const files = (data ?? [])
        .filter((f) => f.name && f.name !== ".emptyFolderPlaceholder")
        .map((f) => {
          const meta = (f.metadata ?? null) as {
            size?: number;
            eTag?: string;
          } | null;
          return {
            name: f.name,
            size: typeof meta?.size === "number" ? meta.size : null,
            createdAt: f.created_at ?? null,
            etag: meta?.eTag ?? null,
          };
        });
      return { files, error: null };
    },
    async head(bucket, key) {
      // list() with a search filter is the cheapest existence check the Storage
      // API offers for a single object.
      const { data, error } = await getServiceSupabase()
        .storage.from(bucket)
        .list("", { limit: 1, search: key });
      if (error) return { file: null, error: error.message };
      const hit = (data ?? []).find((f) => f.name === key);
      if (!hit) return { file: null, error: null };
      const meta = (hit.metadata ?? null) as {
        size?: number;
        eTag?: string;
      } | null;
      return {
        file: {
          name: hit.name,
          size: typeof meta?.size === "number" ? meta.size : null,
          createdAt: hit.created_at ?? null,
          etag: meta?.eTag ?? null,
        },
        error: null,
      };
    },
    async remove(bucket, keys) {
      const { error } = await getServiceSupabase()
        .storage.from(bucket)
        .remove(keys);
      return { error: error ? error.message : null };
    },
    publicUrl(bucket, key) {
      return getServiceSupabase().storage.from(bucket).getPublicUrl(key).data
        .publicUrl;
    },
  };
}

// ---- R2 adapter -----------------------------------------------------------------------------

/** The slice of the R2 bucket binding this code uses (no @cloudflare/workers-types needed). */
export type R2ObjectLike = {
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
  httpMetadata?: { contentType?: string; cacheControl?: string };
};
export type R2BodyLike = R2ObjectLike & { body: ReadableStream | null };
export type R2Like = {
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | Blob | ReadableStream | string,
    options?: {
      httpMetadata?: { contentType?: string; cacheControl?: string };
      onlyIf?: { etagDoesNotMatch?: string };
    },
  ): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2BodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: {
    prefix?: string;
    delimiter?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{
    objects: R2ObjectLike[];
    truncated: boolean;
    cursor?: string;
  }>;
};

/** The Worker's MEDIA binding. Loud when it is missing, as the D1 switch is. */
export async function mediaBinding(): Promise<R2Like> {
  const { getCloudflareContext } = await import("@opennextjs/cloudflare");
  const { env } = await getCloudflareContext({ async: true });
  const bucket = (env as unknown as { MEDIA?: R2Like }).MEDIA;
  if (!bucket) {
    throw new Error(
      "STORAGE_PROVIDER=r2 needs the R2 binding MEDIA (see wrangler.jsonc).",
    );
  }
  return bucket;
}

/** The R2 object key of a bucket's file: "media" keys as they are, others prefixed. */
export function r2Key(bucket: string, key: string): string {
  return bucket === MEDIA_BUCKET ? key : `${bucket}/${key}`;
}

/** Listing stops here: the media library is a few hundred files. */
const LIST_PAGE = 1000;
const LIST_MAX_PAGES = 10;

function toFile(o: R2ObjectLike, name: string): StoredFile {
  return {
    name,
    size: o.size,
    createdAt: o.uploaded.toISOString(),
    etag: o.etag,
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : "Storage request failed.";
}

export function createR2Store(binding: () => Promise<R2Like>): MediaStore {
  return {
    async put(bucket, key, body, contentType, options) {
      try {
        const r2 = await binding();
        const bytes = body instanceof Blob ? await body.arrayBuffer() : body;
        const stored = await r2.put(r2Key(bucket, key), bytes, {
          httpMetadata: {
            contentType,
            ...(options.cacheControl
              ? { cacheControl: options.cacheControl }
              : {}),
          },
          ...(options.upsert ? {} : { onlyIf: { etagDoesNotMatch: "*" } }),
        });
        // A failed precondition answers null: the key exists and upsert is off.
        if (!stored) return { error: "The resource already exists" };
        return { error: null };
      } catch (err) {
        return { error: message(err) };
      }
    },
    async list(bucket, { limit, offset, order }) {
      try {
        const r2 = await binding();
        const prefix = bucket === MEDIA_BUCKET ? "" : `${bucket}/`;
        const all: StoredFile[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < LIST_MAX_PAGES; page++) {
          const res = await r2.list({
            prefix,
            delimiter: "/",
            cursor,
            limit: LIST_PAGE,
          });
          for (const o of res.objects) {
            const name = o.key.slice(prefix.length);
            if (name && name !== ".emptyFolderPlaceholder")
              all.push(toFile(o, name));
          }
          if (!res.truncated || !res.cursor) break;
          cursor = res.cursor;
        }
        all.sort((a, b) => {
          const d = (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
          const byName = a.name.localeCompare(b.name);
          return order === "newest" ? -d || byName : d || byName;
        });
        return { files: all.slice(offset, offset + limit), error: null };
      } catch (err) {
        return { files: [], error: message(err) };
      }
    },
    async head(bucket, key) {
      try {
        const o = await (await binding()).head(r2Key(bucket, key));
        return { file: o ? toFile(o, key) : null, error: null };
      } catch (err) {
        return { file: null, error: message(err) };
      }
    },
    async remove(bucket, keys) {
      try {
        if (keys.length === 0) return { error: null };
        await (await binding()).delete(keys.map((k) => r2Key(bucket, k)));
        return { error: null };
      } catch (err) {
        return { error: message(err) };
      }
    },
    publicUrl(bucket, key) {
      const path = r2Key(bucket, key)
        .split("/")
        .map(encodeURIComponent)
        .join("/");
      return `/media/${path}`;
    },
  };
}

let r2Shared: MediaStore | null = null;

/** The store the callers use. Supabase unless STORAGE_PROVIDER is exactly "r2". */
export function getMediaStore(): MediaStore {
  if (storageProvider() === "r2") {
    r2Shared ??= createR2Store(mediaBinding);
    return r2Shared;
  }
  return supabaseStore();
}
