import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/seo/canonical", () => ({
  siteUrl: () => "https://www.mmg-lawfirm.com",
  canonicalUrl: (p: string) =>
    `https://www.mmg-lawfirm.com${p === "/" ? "" : p}`,
}));
vi.mock("@/lib/data/attorney", () => ({
  getAttorneyProfile: async () => null,
}));
vi.mock("@/lib/data/public-content", () => ({
  getPublicContentFlags: async () => ({ hasBlogPosts: true }),
}));
vi.mock("@/lib/data/blog", () => ({
  getPublishedPosts: vi.fn(async () => [
    {
      slug: "example",
      published_at: "2020-01-01",
      hero_image_url: "/image.jpg",
    },
    {
      slug: "edited",
      published_at: "2026-01-01",
      updated_at: "2026-02-01T10:00:00.123Z",
    },
    {
      slug: "bulk-a",
      published_at: "2025-03-01",
      updated_at: "2026-01-05T00:00:00Z",
    },
    {
      slug: "bulk-b",
      published_at: "2025-06-01",
      updated_at: "2026-01-05T00:00:00Z",
    },
    {
      slug: "untouched",
      published_at: "2026-01-10T08:00:00Z",
      updated_at: "2026-01-10T08:00:00Z",
    },
  ]),
}));
vi.mock("@/lib/data/queries", () => ({
  getPublishedCounties: async () => [
    { slug: "example-county", updated_at: "2026-01-01" },
  ],
  getAllPublishedCities: async () => [
    { county_slug: "example-county", slug: "city", updated_at: null },
  ],
  getPublishedLocationPages: async () => [
    {
      county_slug: "example-county",
      city_slug: "city",
      practice_area_slug: "truck-accidents",
      local_angle_md: "Verified local detail",
      updated_at: "2026-01-02",
    },
    {
      county_slug: "example-county",
      city_slug: "recent-city",
      practice_area_slug: "truck-accidents",
      local_angle_md: "More recently verified local detail",
      updated_at: "2026-10-16T00:01:00Z",
    },
    {
      county_slug: "example-county",
      city_slug: "empty",
      practice_area_slug: "car-accidents",
      local_angle_md: "   ",
    },
    {
      county_slug: "example-county",
      city_slug: "moto-city",
      practice_area_slug: "motorcycle-accidents",
      local_angle_md: "Unique motorcycle context",
      updated_at: "2026-01-02",
    },
    {
      county_slug: "example-county",
      city_slug: "recent-moto-city",
      practice_area_slug: "motorcycle-accidents",
      local_angle_md: "Recently approved local motorcycle body",
      updated_at: "2026-10-16T04:24:45Z",
    },
  ],
}));
import { getSitemapEntries, validSitemapDate } from "./sitemap-entries";
import { getPublishedPosts } from "@/lib/data/blog";
import {
  SITEMAP_CACHE_CONTROL,
  SITEMAP_GROUPS,
  sitemapGroup,
  sitemapIndexXml,
  sitemapXml,
} from "./sitemap-xml";
import robots from "@/app/robots";
import { GET as childGet } from "@/app/sitemaps/[file]/route";
import { isShareable } from "@/lib/cloudflare/page-cache";

describe("sitemap integrity", () => {
  it("does not publish an incomplete sitemap after a data failure", async () => {
    vi.mocked(getPublishedPosts).mockRejectedValueOnce(
      new Error("database unavailable"),
    );
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(getSitemapEntries()).rejects.toThrow("database unavailable");
      expect(getPublishedPosts).toHaveBeenCalledWith(true);
    } finally {
      warning.mockRestore();
    }
  });
  it("preserves all eligible entries across disjoint groups", async () => {
    const entries = await getSitemapEntries();
    const grouped = SITEMAP_GROUPS.flatMap((group) =>
      entries.filter((entry) => sitemapGroup(entry.url) === group),
    );
    expect(grouped.map((e) => e.url).sort()).toEqual(
      entries.map((e) => e.url).sort(),
    );
    expect(new Set(grouped.map((e) => e.url)).size).toBe(entries.length);
  });
  it("includes every practice hub and excludes empty local copy", async () => {
    const urls = (await getSitemapEntries()).map((e) => e.url);
    for (const topic of SITEMAP_GROUPS.slice(0, 3))
      expect(urls).toContain(
        `https://www.mmg-lawfirm.com/practice-areas/${topic}`,
      );
    expect(urls.some((u) => u.includes("/empty/"))).toBe(false);
    // The staging-only design system previews are never listed (OPS-641).
    expect(urls.some((u) => u.includes("design-system"))).toBe(false);
  });
  it("does not invent lastmod for static pages, uses a post's own edit time, and leaves out publication and shared times", async () => {
    const entries = await getSitemapEntries();
    expect(
      entries.find((e) => e.url.endsWith("/practice-areas/car-accidents"))
        ?.lastModified,
    ).toBeUndefined();
    expect(
      entries.find((e) => e.url.endsWith("/blog/example"))?.lastModified,
    ).toBeUndefined();
    expect(
      entries.find((e) => e.url.endsWith("/blog/edited"))?.lastModified,
    ).toEqual(new Date("2026-02-01T10:00:00.123Z"));
    for (const slug of ["bulk-a", "bulk-b", "untouched"])
      expect(
        entries.find((e) => e.url.endsWith(`/blog/${slug}`))?.lastModified,
      ).toBeUndefined();
    expect(
      entries.find((e) => e.url.endsWith("/example-county"))?.lastModified,
    ).toEqual(new Date("2026-01-01"));
  });
  it("omits missing invalid and future dates", () => {
    for (const value of [null, undefined, "", "not a date", "2999-01-01"])
      expect(validSitemapDate(value)).toBeUndefined();
  });
  it("accounts for approved shared-copy edits without stamping unrelated pages", async () => {
    const entries = await getSitemapEntries();
    expect(entries.find((e) => e.url.endsWith("/example-county/city/truck-accidents"))?.lastModified)
      .toEqual(new Date("2026-10-16"));
    expect(entries.find((e) => e.url.endsWith("/practice-areas/bicycle-accidents"))?.lastModified)
      .toEqual(new Date("2026-10-16"));
    expect(entries.find((e) => e.url.endsWith("/practice-areas/employment-law"))?.lastModified)
      .toBeUndefined();
    expect(entries.find((e) => e.url.endsWith("/example-county/recent-city/truck-accidents"))?.lastModified)
      .toEqual(new Date("2026-10-16T00:01:00Z"));
  });
  it("produces four absolute sitemap links", () => {
    const xml = sitemapIndexXml();
    expect(xml.match(/<sitemap>/g)).toHaveLength(4);
    for (const group of SITEMAP_GROUPS)
      expect(xml).toContain(
        `https://www.mmg-lawfirm.com/sitemaps/${group}.xml`,
      );
  });
  it("uses the motorcycle city revision but preserves a later CMS edit and excludes its hub", async () => {
    const entries = await getSitemapEntries();
    expect(entries.find((e) => e.url.endsWith("/moto-city/motorcycle-accidents"))?.lastModified)
      .toEqual(new Date("2026-10-16T04:22:42Z"));
    expect(entries.find((e) => e.url.endsWith("/recent-moto-city/motorcycle-accidents"))?.lastModified)
      .toEqual(new Date("2026-10-16T04:24:45Z"));
    expect(entries.find((e) => e.url.endsWith("/practice-areas/motorcycle-accidents"))?.lastModified)
      .toBeUndefined();
  });
  it("escapes XML and retains image discovery", () => {
    const xml = sitemapXml([
      {
        url: "https://example.com/a?x=1&y=2",
        images: ['https://example.com/image?a="b"&c=d'],
      },
    ]);
    expect(xml).toContain("x=1&amp;y=2");
    expect(xml).toContain("a=&quot;b&quot;&amp;c=d");
    expect(xml).toContain("<image:image>");
    expect(xml).not.toContain("<lastmod>");
  });
  it("routes service pages to the right topic", () => {
    expect(
      sitemapGroup(
        "https://www.mmg-lawfirm.com/locations/a/b/motorcycle-accidents",
      ),
    ).toBe("motorcycle-accidents");
    expect(sitemapGroup("https://www.mmg-lawfirm.com/contact")).toBe("other");
  });
  it("rejects unknown sitemap files", async () => {
    const response = await childGet(new Request("https://example.com"), {
      params: Promise.resolve({ file: "invalid.xml" }),
    });
    expect(response.status).toBe(404);
  });
  it("serves XML with only the requested topic", async () => {
    const response = await childGet(new Request("https://example.com"), {
      params: Promise.resolve({ file: "truck-accidents.xml" }),
    });
    expect(response.headers.get("Content-Type")).toContain("application/xml");
    const xml = await response.text();
    expect(xml).toContain("/practice-areas/truck-accidents");
    expect(xml).not.toContain("/practice-areas/car-accidents");
  });
  it("lets the edge store every topic sitemap, but not a missing one", async () => {
    for (const group of SITEMAP_GROUPS) {
      const response = await childGet(new Request("https://example.com"), {
        params: Promise.resolve({ file: `${group}.xml` }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe(SITEMAP_CACHE_CONTROL);
      expect(isShareable(response)).toBe(true);
    }
    const missing = await childGet(new Request("https://example.com"), {
      params: Promise.resolve({ file: "nope.xml" }),
    });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Cache-Control")).toBeNull();
    expect(isShareable(missing)).toBe(false);
  });
  it("keeps the sitemap body the same when the cache header is added", async () => {
    const entries = await getSitemapEntries();
    const response = await childGet(new Request("https://example.com"), {
      params: Promise.resolve({ file: "car-accidents.xml" }),
    });
    expect(await response.text()).toBe(
      sitemapXml(
        entries.filter((entry) => sitemapGroup(entry.url) === "car-accidents"),
      ),
    );
  });
  it("preserves robots crawl rules without unsupported Host", () => {
    expect(robots().host).toBeUndefined();
    expect(robots().sitemap).toBe("https://www.mmg-lawfirm.com/sitemap.xml");
    expect(robots().rules).toEqual([
      { userAgent: "*", allow: "/", disallow: ["/admin", "/api", "/login"] },
    ]);
  });
});
