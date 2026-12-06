/**
 * Read helpers for public-facing pages: published case_results and approved
 * testimonials. Fall back to empty arrays when Supabase isn't configured so
 * the static build stays green during dev-without-Supabase.
 */

import { cache } from "react";

import type { CaseResult } from "@/components/marketing/case-result-card";
import type { Testimonial } from "@/components/marketing/testimonial-card";
import { isDataConfigured } from "@/lib/db/configured";
import { getStaticSupabase } from "@/lib/supabase/server";

export type PublicContentFlags = {
  hasCaseResults: boolean;
  hasTestimonials: boolean;
  hasBlogPosts: boolean;
};

/**
 * Whether each dynamic content surface has any live rows. Drives the
 * "hide it entirely when empty" rule across the public site: sections,
 * dedicated pages (which 404), nav links, and the sitemap all consult
 * this so visitors never see an empty placeholder. Wrapped in React
 * `cache` so header + footer + page share a single set of count queries
 * per render.
 */
export const getPublicContentFlags = cache(
  async (): Promise<PublicContentFlags> => {
    if (!isDataConfigured()) {
      return {
        hasCaseResults: false,
        hasTestimonials: false,
        hasBlogPosts: false,
      };
    }
    const supabase = getStaticSupabase();
    const nowIso = new Date().toISOString();
    const [caseResults, testimonials, blog] = await Promise.all([
      supabase
        .from("case_results")
        .select("id", { count: "exact", head: true })
        .eq("is_published", true),
      supabase
        .from("testimonials")
        .select("id", { count: "exact", head: true })
        .eq("is_approved", true),
      supabase
        .from("blog_posts")
        .select("id", { count: "exact", head: true })
        .eq("is_published", true)
        .lte("published_at", nowIso),
    ]);
    return {
      hasCaseResults: (caseResults.count ?? 0) > 0,
      hasTestimonials: (testimonials.count ?? 0) > 0,
      hasBlogPosts: (blog.count ?? 0) > 0,
    };
  },
);

type DbCaseResult = {
  id: string;
  headline: string;
  amount_display: string | null;
  year: number | null;
  anonymized_summary_md: string;
  practice_areas: { name: string } | null;
  counties: { short_name: string } | null;
};

type DbTestimonial = {
  id: string;
  quote: string;
  client_initials: string;
  city: string | null;
  rating: number | null;
  practice_areas: { name: string } | null;
};

// TODO(human): mmg-lawfirm.com has never published case results — the live
// site sitemap covers homepage + practice areas + about/contact, and
// /case-results 404s. Per spec hard rule #6, nothing is invented here. To
// populate this surface, the attorney enters anonymized results at
// /admin/case-results; rows with is_published=true flow in automatically.
export async function getPublishedCaseResults(
  limit = 24,
): Promise<CaseResult[]> {
  if (!isDataConfigured()) return [];
  const supabase = getStaticSupabase();
  const { data, error } = await supabase
    .from("case_results")
    .select(
      `id, headline, amount_display, year, anonymized_summary_md,
       practice_areas(name), counties(short_name)`,
    )
    .eq("is_published", true)
    .order("year", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) {
    console.warn("[public-content] case-results:", error.message);
    return [];
  }
  return ((data ?? []) as unknown as DbCaseResult[]).map((r) => ({
    id: r.id,
    headline: r.headline,
    amountDisplay: r.amount_display ?? undefined,
    practiceArea: r.practice_areas?.name,
    county: r.counties?.short_name,
    year: r.year ?? undefined,
    summary: r.anonymized_summary_md,
  }));
}

/** Case results filtered to a single practice-area slug. Used to render
 *  inline result cards on /practice-areas/[slug]. */
export async function getCaseResultsForPracticeArea(
  slug: string,
  limit = 3,
): Promise<CaseResult[]> {
  if (!isDataConfigured()) return [];
  const supabase = getStaticSupabase();
  // Join practice_areas, filter by slug, take recent published rows.
  const { data, error } = await supabase
    .from("case_results")
    .select(
      `id, headline, amount_display, year, anonymized_summary_md,
       practice_areas!inner(slug, name), counties(short_name)`,
    )
    .eq("is_published", true)
    .eq("practice_areas.slug", slug)
    .order("year", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) {
    console.warn(
      "[public-content] case-results-for-practice-area:",
      error.message,
    );
    return [];
  }
  return ((data ?? []) as unknown as DbCaseResult[]).map((r) => ({
    id: r.id,
    headline: r.headline,
    amountDisplay: r.amount_display ?? undefined,
    practiceArea: r.practice_areas?.name,
    county: r.counties?.short_name,
    year: r.year ?? undefined,
    summary: r.anonymized_summary_md,
  }));
}

// TODO(human): the live site links out to Yelp (yelp.com/biz/mmg-law-firm-
// glendale) rather than republishing testimonials. Yelp blocks automated
// fetching, and CRPC 7.1 wants attorney review on every published quote, so
// per spec hard rule #6 no testimonials are seeded. The attorney enters
// initials + quote + rating at /admin/content/testimonials; rows with
// is_approved=true flow in automatically.
export async function getApprovedTestimonials(
  limit = 24,
): Promise<Testimonial[]> {
  if (!isDataConfigured()) return [];
  const supabase = getStaticSupabase();
  const { data, error } = await supabase
    .from("testimonials")
    .select(
      `id, quote, client_initials, city, rating,
       practice_areas(name)`,
    )
    .eq("is_approved", true)
    .order("display_order", { ascending: true })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) {
    console.warn("[public-content] testimonials:", error.message);
    return [];
  }
  return ((data ?? []) as unknown as DbTestimonial[]).map((t) => ({
    id: t.id,
    quote: t.quote,
    initials: t.client_initials,
    city: t.city ?? undefined,
    rating: t.rating ?? undefined,
    practiceArea: t.practice_areas?.name,
  }));
}
