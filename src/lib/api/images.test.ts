import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MediaStore } from "@/lib/storage/provider";

const store: { [K in keyof MediaStore]: ReturnType<typeof vi.fn> } = {
  put: vi.fn(),
  list: vi.fn(),
  head: vi.fn(),
  remove: vi.fn(),
  publicUrl: vi.fn(),
};
vi.mock("@/lib/storage/provider", () => ({
  MEDIA_BUCKET: "media",
  getMediaStore: () => store,
}));
vi.mock("@/lib/supabase/admin", () => ({ getServiceSupabase: () => ({}) }));

import { deleteImage, listImages, storeImageBytes } from "./images";

beforeEach(() => {
  for (const f of Object.values(store)) f.mockReset();
  store.publicUrl.mockImplementation(
    (_b: string, k: string) => `https://cdn.test/${k}`,
  );
});

describe("the image API on the storage port keeps its statuses", () => {
  it("rejects a bad type with 415, an empty file with 400 and a big one with 413, without storing", async () => {
    expect(
      await storeImageBytes(new Uint8Array([1]), "text/html"),
    ).toMatchObject({ ok: false, status: 415 });
    expect(await storeImageBytes(new Uint8Array(0), "image/png")).toMatchObject(
      { ok: false, status: 400 },
    );
    expect(
      await storeImageBytes(new Uint8Array(10 * 1024 * 1024 + 1), "image/png"),
    ).toMatchObject({ ok: false, status: 413 });
    expect(store.put).not.toHaveBeenCalled();
  });

  it("stores under a fresh key, upsert off, and answers the public URL", async () => {
    store.put.mockResolvedValue({ error: null });
    const res = await storeImageBytes(
      new Uint8Array([1, 2]),
      "image/jpeg",
      "My Photo.JPG",
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    expect(res.name).toMatch(/^\d+-[0-9a-f]{8}-my-photo\.jpg$/);
    expect(res.url).toBe(`https://cdn.test/${res.name}`);
    expect(store.put).toHaveBeenCalledWith(
      "media",
      res.name,
      expect.any(Uint8Array),
      "image/jpeg",
      { upsert: false },
    );
  });

  it("answers 500 with the store's message when the put fails", async () => {
    store.put.mockResolvedValue({ error: "The resource already exists" });
    expect(await storeImageBytes(new Uint8Array([1]), "image/png")).toEqual({
      ok: false,
      status: 500,
      error: "The resource already exists",
    });
  });

  it("lists newest first in the API shape, and throws the store's message on an error", async () => {
    store.list.mockResolvedValueOnce({
      files: [
        {
          name: "a.png",
          size: 4,
          createdAt: "2026-01-01T00:00:00Z",
          etag: "e",
        },
      ],
      error: null,
    });
    expect(await listImages(50, 10)).toEqual([
      {
        name: "a.png",
        url: "https://cdn.test/a.png",
        size: 4,
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    expect(store.list).toHaveBeenCalledWith("media", {
      limit: 50,
      offset: 10,
      order: "newest",
    });
    store.list.mockResolvedValueOnce({ files: [], error: "down" });
    await expect(listImages(1, 0)).rejects.toThrow("down");
  });

  it("deletes by name and reports the store's error", async () => {
    store.remove.mockResolvedValueOnce({ error: null });
    expect(await deleteImage("a.png")).toEqual({ ok: true });
    expect(store.remove).toHaveBeenCalledWith("media", ["a.png"]);
    store.remove.mockResolvedValueOnce({ error: "nope" });
    expect(await deleteImage("a.png")).toEqual({ ok: false, error: "nope" });
  });
});
