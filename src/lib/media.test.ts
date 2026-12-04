import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ATTORNEY_IMAGE_POOL,
  mediaUrl,
  pickAttorneyImage,
  resolveMediaUrl,
  resolveMediaUrlsInText,
} from "@/lib/media";

describe("pickAttorneyImage", () => {
  it("always returns a pool member", () => {
    for (const seed of ["car-accidents", "los-angeles", "glendale/burbank"]) {
      expect(ATTORNEY_IMAGE_POOL).toContain(pickAttorneyImage(seed));
    }
  });

  it("is deterministic for a given seed", () => {
    expect(pickAttorneyImage("truck-accidents")).toBe(
      pickAttorneyImage("truck-accidents"),
    );
  });

  it("spreads distinct slugs across multiple pool entries", () => {
    const slugs = [
      "car-accidents",
      "truck-accidents",
      "motorcycle-accidents",
      "pedestrian-accidents",
      "slip-and-fall",
      "dog-bites",
      "wrongful-death",
      "brain-injuries",
      "los-angeles",
      "san-diego",
      "glendale/burbank",
      "orange/irvine/car-accidents",
    ];
    const picked = new Set(slugs.map(pickAttorneyImage));
    // A good hash should land these on several different photos, not one.
    expect(picked.size).toBeGreaterThanOrEqual(5);
  });
});

describe("mediaUrl", () => {
  it("encodes the object name into the public bucket path", () => {
    const url = mediaUrl("a b.png");
    expect(url).toContain("/storage/v1/object/public/media/");
    expect(url).toContain("a%20b.png");
  });
});

describe("resolveMediaUrl (OPS-465)", () => {
  const SB = "https://abc.supabase.co/storage/v1/object/public";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("changes nothing with the default provider", () => {
    expect(resolveMediaUrl(`${SB}/media/a.png`)).toBe(`${SB}/media/a.png`);
    expect(resolveMediaUrlsInText(`![x](${SB}/media/a.png)`)).toBe(
      `![x](${SB}/media/a.png)`,
    );
    expect(mediaUrl("a b.png")).toContain(
      "/storage/v1/object/public/media/a%20b.png",
    );
  });

  it("maps a Supabase public URL to the site's /media path with r2", () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    expect(resolveMediaUrl(`${SB}/media/a%20b.png`)).toBe("/media/a%20b.png");
    expect(resolveMediaUrl(`${SB}/attorney-headshots/mihran/1.jpg?t=2`)).toBe(
      "/media/attorney-headshots/mihran/1.jpg",
    );
    expect(mediaUrl("a b.png")).toBe("/media/a%20b.png");
  });

  it("leaves an external URL, a relative path, null and undefined alone", () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    expect(resolveMediaUrl("https://cdn.example.com/media/a.png")).toBe(
      "https://cdn.example.com/media/a.png",
    );
    expect(
      resolveMediaUrl(
        "https://abc.supabase.co/storage/v1/object/public/other/a.png",
      ),
    ).toBe("https://abc.supabase.co/storage/v1/object/public/other/a.png");
    expect(resolveMediaUrl("/media/a.png")).toBe("/media/a.png");
    expect(resolveMediaUrl(null)).toBeNull();
    expect(resolveMediaUrl(undefined)).toBeUndefined();
  });

  it("maps every Supabase media URL inside a markdown body", () => {
    vi.stubEnv("STORAGE_PROVIDER", "r2");
    const body = `Intro ![a](${SB}/media/a.png) and <img src="${SB}/media/b.webp"> and [site](https://example.com/x).`;
    expect(resolveMediaUrlsInText(body)).toBe(
      `Intro ![a](/media/a.png) and <img src="/media/b.webp"> and [site](https://example.com/x).`,
    );
  });
});
