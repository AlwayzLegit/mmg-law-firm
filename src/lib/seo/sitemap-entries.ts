import type { MetadataRoute } from "next";

import { getAttorneyProfile } from "@/lib/data/attorney";
import { blogPageCount, blogPagePath } from "@/lib/blog-pagination";
import { getPublishedPosts } from "@/lib/data/blog";
import { PRACTICE_AREAS } from "@/lib/data/practice-areas";
import {
  getAllPublishedCities,
  getPublishedCounties,
  getPublishedLocationPages,
} from "@/lib/data/queries";
import { canonicalUrl, siteUrl } from "@/lib/seo/canonical";
import { sharedContentRevision } from "@/lib/seo/content-revisions";
import { ROUTED_LOCALES, localePath } from "@/lib/i18n/config";
import { LOCALIZED_PATHS, localeAlternates, localePagesLive } from "@/lib/i18n/routes";
import { V3_GUIDES } from "@/lib/v3/pages";

/** Normalize a possibly-relative image URL to absolute for the sitemap. */
function absImage(url: string | null | undefined): string | null {
  if (!url) return null;
  if (/^https?:\/\//.test(url)) return url;
  return `${siteUrl()}${url.startsWith("/") ? "" : "/"}${url}`;
}

// Shared inventory for the four topic sitemaps. Keep page metadata out of
// this pipeline: the owner's title/description freeze applies sitewide.

const STATIC_ROUTES: Array<{
  path: string;
  priority: number;
  changeFrequency: MetadataRoute.Sitemap[number]["changeFrequency"];
}> = [
  { path: "/", priority: 1.0, changeFrequency: "weekly" },
  {
    path: "/attorneys/mihran-ghazaryan",
    priority: 0.9,
    changeFrequency: "monthly",
  },
  { path: "/practice-areas", priority: 0.8, changeFrequency: "monthly" },
  { path: "/locations", priority: 0.8, changeFrequency: "monthly" },
  { path: "/case-results", priority: 0.6, changeFrequency: "monthly" },
  { path: "/reviews", priority: 0.6, changeFrequency: "monthly" },
  { path: "/blog", priority: 0.6, changeFrequency: "weekly" },
  { path: "/contact", priority: 0.7, changeFrequency: "yearly" },
  { path: "/legal/privacy", priority: 0.3, changeFrequency: "yearly" },
  { path: "/legal/disclaimer", priority: 0.3, changeFrequency: "yearly" },
  { path: "/legal/accessibility", priority: 0.3, changeFrequency: "yearly" },
  { path: "/legal/ccpa", priority: 0.3, changeFrequency: "yearly" },
];

export async function getSitemapEntries(): Promise<MetadataRoute.Sitemap> {
  // Don't advertise content index pages that have nothing published yet —
  // they 404, so listing them would be a soft-404 in Search Console.
  const posts = await getPublishedPosts(true);
  // /case-results and /reviews always render the v3 guide content now.
  const staticRoutes = STATIC_ROUTES.filter((r) =>
    r.path === "/blog" ? posts.length > 0 : true,
  );

  // Attorney headshot, attached to the bio route as an indexable image.
  let attorneyHeadshot: string | null = null;
  try {
    const attorney = await getAttorneyProfile("mihran-ghazaryan");
    attorneyHeadshot = absImage(attorney?.headshot_url);
  } catch (err) {
    console.warn("[sitemap] attorney:", err);
  }

  const entries: MetadataRoute.Sitemap = staticRoutes.map((r) => ({
    url: canonicalUrl(r.path),
    changeFrequency: r.changeFrequency,
    priority: r.priority,
    ...(r.path === "/attorneys/mihran-ghazaryan" && attorneyHeadshot
      ? { images: [attorneyHeadshot] }
      : {}),
  }));

  // Localized landing + contact pages, once published (hreflang in both
  // directions so Google pairs them with the English originals).
  if (localePagesLive()) {
    for (const enPath of LOCALIZED_PATHS) {
      const languages = localeAlternates(enPath);
      const en = entries.find((e) => e.url === canonicalUrl(enPath));
      if (en && languages) en.alternates = { languages };
      for (const loc of ROUTED_LOCALES) {
        entries.push({
          url: canonicalUrl(localePath(loc, enPath)),
          changeFrequency: "monthly",
          priority: enPath === "/" ? 0.8 : 0.6,
          ...(languages ? { alternates: { languages } } : {}),
        });
      }
    }
  }
  // Guide pages from the v3 design (root-level slugs).
  for (const g of V3_GUIDES) {
    entries.push({
      url: canonicalUrl(g.path),
      changeFrequency: "monthly",
      priority: ["car", "truck", "moto", "injury"].includes(g.group)
        ? 0.8
        : 0.6,
    });
  }

  // Practice areas. Static seed is canonical for these — listed even when
  // DB has them unpublished, since the static content is what renders.
  for (const p of PRACTICE_AREAS) {
    entries.push({
      url: canonicalUrl(`/practice-areas/${p.slug}`),
      changeFrequency: "monthly",
      priority: 0.8,
    });
  }

  // Published counties.
  try {
    const counties = await getPublishedCounties(true);
    for (const c of counties) {
      entries.push({
        url: canonicalUrl(`/locations/${c.slug}`),
        lastModified: validSitemapDate(c.updated_at),
        changeFrequency: "monthly",
        priority: 0.7,
      });
    }
  } catch (err) {
    console.warn("[sitemap] counties:", err);
    throw err;
  }

  // Published cities.
  try {
    const cities = await getAllPublishedCities(true);
    for (const city of cities) {
      entries.push({
        url: canonicalUrl(`/locations/${city.county_slug}/${city.slug}`),
        lastModified: validSitemapDate(city.updated_at),
        changeFrequency: "monthly",
        priority: 0.6,
      });
    }
  } catch (err) {
    console.warn("[sitemap] cities:", err);
    throw err;
  }

  // Published city × practice pages — only those with non-empty
  // local_angle_md per spec §17.
  try {
    const pages = await getPublishedLocationPages(true);
    for (const page of pages) {
      if (!page.local_angle_md?.trim()) continue;
      entries.push({
        url: canonicalUrl(
          `/locations/${page.county_slug}/${page.city_slug}/${page.practice_area_slug}`,
        ),
        lastModified: validSitemapDate(page.updated_at),
        changeFrequency: "monthly",
        priority: 0.5,
      });
    }
  } catch (err) {
    console.warn("[sitemap] location-pages:", err);
    throw err;
  }

  // Older pages of the blog index (/blog itself is in STATIC_ROUTES), then
  // the published posts. Listing the index pages also gets them pre-loaded
  // into the page store on deploy.
  try {
    for (let page = 2; page <= blogPageCount(posts.length); page++) {
      entries.push({
        url: canonicalUrl(blogPagePath(page)),
        changeFrequency: "weekly",
        priority: 0.3,
      });
    }
    const postModified = postLastModified(posts);
    for (const post of posts) {
      const hero = absImage(post.hero_image_url);
      entries.push({
        url: canonicalUrl(`/blog/${post.slug}`),
        // Publication is not a modification date. A post's own updated time
        // is used only when it is later than publication and no other post
        // shares it; a shared time is a bulk write, not an edit, so it is
        // left out rather than guessed (OPS-829).
        lastModified: postModified.get(post.slug),
        changeFrequency: "monthly",
        priority: 0.6,
        ...(hero ? { images: [hero] } : {}),
      });
    }
  } catch (err) {
    console.warn("[sitemap] blog:", err);
    throw err;
  }

  const revisedEntries = entries.map((entry) => {
    const revision = validSitemapDate(sharedContentRevision(new URL(entry.url).pathname));
    if (!revision) return entry;
    const stored = entry.lastModified instanceof Date
      ? entry.lastModified : validSitemapDate(entry.lastModified);
    return { ...entry, lastModified: stored && stored > revision ? stored : revision };
  });
  return [...new Map(revisedEntries.map((entry) => [entry.url, entry])).values()];
}

/**
 * Last modified date per post slug, for the sitemap. Takes the same time the
 * post page gives as dateModified (articleModifiedAt in schema.ts), keeps it
 * only when it is the updated time (strictly later than publication), is a
 * valid past date, and is held by exactly one published post. A time that two or more posts share to
 * the millisecond came from a bulk write, so it is left out (OPS-829).
 */
export function postLastModified(
  posts: Array<{
    slug: string;
    published_at?: string | null;
    updated_at?: string | null;
  }>,
): Map<string, Date> {
  const candidates = new Map<string, Date>();
  const holders = new Map<number, number>();
  for (const post of posts) {
    if (!post.published_at || !post.updated_at) continue;
    const date = validSitemapDate(post.updated_at);
    const published = Date.parse(post.published_at);
    // Same rule as the post page's dateModified: the updated time counts only
    // when it is strictly later than publication.
    if (!date || Number.isNaN(published) || date.getTime() <= published) continue;
    candidates.set(post.slug, date);
    holders.set(date.getTime(), (holders.get(date.getTime()) ?? 0) + 1);
  }
  for (const [slug, date] of [...candidates]) {
    if ((holders.get(date.getTime()) ?? 0) > 1) candidates.delete(slug);
  }
  return candidates;
}

export function validSitemapDate(value?: string | null): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.getTime() <= Date.now()
    ? date
    : undefined;
}
