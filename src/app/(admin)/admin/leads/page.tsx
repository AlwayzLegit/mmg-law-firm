import Link from "next/link";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  KanbanSquare,
  PlayCircle,
  Search,
  Tag,
} from "lucide-react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { canDownloadLeads, requireAdmin } from "@/lib/auth/require-admin";
import { getTagVocabulary } from "@/lib/data/lead-tags";
import { previousMonth } from "@/lib/ads/offline-conversions";
import { sanitizeSearchTerm as sanitize, slugish } from "@/lib/search";
import { getServerSupabase } from "@/lib/supabase/server";
import { channelOf } from "@/lib/analytics/attribution";

import LeadsTable, { type LeadRow } from "./leads-table";
import SavedViews, { type SavedView } from "./saved-views";

const ASSIGNEE_OPTIONS = ["all", "me", "unassigned"] as const;
type Assignee = (typeof ASSIGNEE_OPTIONS)[number];

const STATUS_OPTIONS = [
  "all",
  "new",
  "contacted",
  "qualified",
  "signed",
  "rejected",
  "spam",
] as const;

const CLOSED = ["signed", "rejected", "spam"];

type SearchParams = {
  status?: string;
  q?: string;
  due?: string;
  page?: string;
  source?: string;
  pa?: string;
  county?: string;
  assignee?: string;
  tag?: string;
};

const PAGE_SIZE = 50;

export default async function LeadsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;
  const status = STATUS_OPTIONS.includes(
    (params.status ?? "all") as (typeof STATUS_OPTIONS)[number],
  )
    ? (params.status ?? "all")
    : "all";
  const due = params.due === "1";
  const rawQ = (params.q ?? "").trim();
  const q = sanitize(rawQ);
  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);
  const from = (page - 1) * PAGE_SIZE;
  const to = from + PAGE_SIZE - 1;
  const source = slugish(params.source);
  const paSlug = slugish(params.pa);
  const countySlug = slugish(params.county);
  const assignee: Assignee = ASSIGNEE_OPTIONS.includes(
    params.assignee as Assignee,
  )
    ? (params.assignee as Assignee)
    : "all";
  const tag = (params.tag ?? "").trim().toLowerCase().slice(0, 30);

  const { user, profile } = await requireAdmin();
  // The two file routes check this again; here it only hides their buttons.
  const mayDownload = canDownloadLeads(profile.role);
  const supabase = await getServerSupabase();

  // Resolve drill-down slugs to FK ids (from analytics rankings).
  let paId: string | null = null;
  let paName: string | null = null;
  if (paSlug) {
    const { data } = await supabase
      .from("practice_areas")
      .select("id, name")
      .eq("slug", paSlug)
      .maybeSingle();
    paId = data?.id ?? null;
    paName = (data?.name as string | undefined) ?? null;
  }
  let countyId: string | null = null;
  let countyName: string | null = null;
  if (countySlug) {
    const { data } = await supabase
      .from("counties")
      .select("id, name")
      .eq("slug", countySlug)
      .maybeSingle();
    countyId = data?.id ?? null;
    countyName = (data?.name as string | undefined) ?? null;
  }

  let query = supabase
    .from("leads")
    .select(
      "id, full_name, phone, email, status, created_at, follow_up_at, tags, utm_source, utm_medium, gclid, referrer",
      {
        count: "exact",
      },
    )
    // Merged duplicates drop out of every list view.
    .is("merged_into", null)
    .order("created_at", { ascending: false })
    .range(from, to);

  if (source) query = query.eq("utm_source", source);
  if (paId) query = query.eq("practice_area_id", paId);
  if (countyId) query = query.eq("county_id", countyId);
  if (tag) query = query.contains("tags", [tag]);
  if (assignee === "me") query = query.eq("assigned_to", user.id);
  else if (assignee === "unassigned") query = query.is("assigned_to", null);

  if (due) {
    query = query
      .not("follow_up_at", "is", null)
      .lte("follow_up_at", new Date().toISOString())
      .not("status", "in", `(${CLOSED.join(",")})`)
      .order("follow_up_at", { ascending: true });
  } else if (status !== "all") {
    query = query.eq("status", status);
  } else {
    // Default view excludes spam — explicit filter shows them.
    query = query.neq("status", "spam");
  }

  if (q) {
    query = query.or(
      `full_name.ilike.%${q}%,email.ilike.%${q}%,phone.ilike.%${q}%`,
    );
  }

  const { data, error, count } = await query;
  const rows = ((data ?? []) as Array<LeadRow & {
    utm_source: string | null;
    utm_medium: string | null;
    gclid: string | null;
    referrer: string | null;
  }>).map(({ utm_source, utm_medium, gclid, referrer, ...rest }) => ({
    ...rest,
    channel: channelOf({ utm_source, utm_medium, gclid, referrer }),
  }));
  const total = count ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  // This admin's saved filter presets (RLS scopes to the owner).
  const { data: viewRows } = await supabase
    .from("lead_saved_views")
    .select("id, name, query")
    .order("created_at", { ascending: true });
  const savedViews = (viewRows ?? []) as SavedView[];

  // Existing tag vocabulary for the bulk-tag autocomplete.
  const tagSuggestions = await getTagVocabulary(supabase);

  // Common filter params shared by page links + export.
  function applyFilters(sp: URLSearchParams) {
    if (due) sp.set("due", "1");
    else if (status !== "all") sp.set("status", status);
    if (rawQ) sp.set("q", rawQ);
    if (source) sp.set("source", source);
    if (paSlug) sp.set("pa", paSlug);
    if (countySlug) sp.set("county", countySlug);
    if (assignee !== "all") sp.set("assignee", assignee);
    if (tag) sp.set("tag", tag);
  }

  // Build an assignee-filter link that keeps status/due/search but resets page.
  function assigneeHref(target: Assignee): string {
    const sp = new URLSearchParams();
    if (due) sp.set("due", "1");
    else if (status !== "all") sp.set("status", status);
    if (rawQ) sp.set("q", rawQ);
    if (source) sp.set("source", source);
    if (paSlug) sp.set("pa", paSlug);
    if (countySlug) sp.set("county", countySlug);
    if (tag) sp.set("tag", tag);
    if (target !== "all") sp.set("assignee", target);
    const qs = sp.toString();
    return `/admin/leads${qs ? `?${qs}` : ""}`;
  }

  // Build a querystring for page links that preserves the active filters.
  function pageHref(targetPage: number): string {
    const sp = new URLSearchParams();
    applyFilters(sp);
    if (targetPage > 1) sp.set("page", String(targetPage));
    const qs = sp.toString();
    return `/admin/leads${qs ? `?${qs}` : ""}`;
  }

  // Preserve the active filters in the export link.
  const exportParams = new URLSearchParams();
  applyFilters(exportParams);
  const exportHref = `/admin/leads/export${exportParams.toString() ? `?${exportParams}` : ""}`;

  // Link that drops just the tag filter, keeping everything else.
  const tagClearParams = new URLSearchParams();
  applyFilters(tagClearParams);
  tagClearParams.delete("tag");
  const clearTagHref = `/admin/leads${tagClearParams.toString() ? `?${tagClearParams}` : ""}`;

  // Current filters as a querystring, for the saved-views "save current" +
  // active-view highlighting (page is never part of a view).
  const viewParams = new URLSearchParams();
  applyFilters(viewParams);
  const currentQuery = viewParams.toString();

  // Active drill-down filter, for a removable chip.
  const drillLabel = source
    ? `Source: ${source}`
    : paId
      ? `Practice area: ${paName ?? paSlug}`
      : countyId
        ? `County: ${countyName ?? countySlug}`
        : null;

  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-medium tracking-tight">
            Leads
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">
            {due
              ? "Follow-ups that are due or overdue, soonest first."
              : "Most recent first. Click any name for details. Tick rows for bulk actions."}
            {!due && status === "all"
              ? " Spam is hidden — pick the spam filter to review."
              : null}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {/* Plain anchor: /admin/leads/next is a redirecting route handler,
              not a page, so we want a full navigation (not RSC prefetch). */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a
            href="/admin/leads/next"
            className="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium"
          >
            <PlayCircle className="h-3.5 w-3.5" aria-hidden />
            Work next
          </a>
          <Link
            href="/admin/leads/board"
            className="border-border hover:bg-secondary inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium"
          >
            <KanbanSquare className="h-3.5 w-3.5" aria-hidden />
            Board view
          </Link>
          <Link
            href="/admin/leads/tags"
            className="border-border hover:bg-secondary inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium"
          >
            <Tag className="h-3.5 w-3.5" aria-hidden />
            Manage tags
          </Link>
          {mayDownload ? (
            <>
              <a
                href={exportHref}
                className="border-border hover:bg-secondary inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium"
              >
                <Download className="h-3.5 w-3.5" aria-hidden />
                Export CSV
              </a>
              <form
                action="/admin/leads/ads-conversions"
                method="get"
                className="flex items-center gap-1.5"
              >
                <label htmlFor="ads-month" className="sr-only">
                  Month for the Google Ads file
                </label>
                <input
                  id="ads-month"
                  type="month"
                  name="month"
                  required
                  defaultValue={previousMonth()}
                  className="border-border bg-background rounded-md border px-2 py-1 text-xs"
                />
                <button
                  type="submit"
                  className="border-border hover:bg-secondary inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden />
                  Google Ads file
                </button>
              </form>
            </>
          ) : null}
        </div>
      </div>

      <SavedViews
        views={savedViews}
        currentQuery={currentQuery}
        activeQuery={currentQuery}
      />

      {drillLabel ? (
        <div className="mt-4 flex items-center gap-2">
          <span className="border-primary/30 bg-primary/10 text-primary inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium">
            {drillLabel}
            <Link
              href={
                due
                  ? "/admin/leads?due=1"
                  : status !== "all"
                    ? `/admin/leads?status=${status}`
                    : "/admin/leads"
              }
              aria-label="Clear this filter"
              className="hover:text-primary/70"
            >
              ✕
            </Link>
          </span>
        </div>
      ) : null}

      {tag ? (
        <div className="mt-4 flex items-center gap-2">
          <span className="border-primary/30 bg-primary/10 text-primary inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium">
            Tag: {tag}
            <Link
              href={clearTagHref}
              aria-label="Clear tag filter"
              className="hover:text-primary/70"
            >
              ✕
            </Link>
          </span>
        </div>
      ) : null}

      <form method="get" className="mt-6 flex max-w-md items-center gap-2">
        {tag ? <input type="hidden" name="tag" value={tag} /> : null}
        {due ? <input type="hidden" name="due" value="1" /> : null}
        {!due && status !== "all" ? (
          <input type="hidden" name="status" value={status} />
        ) : null}
        {source ? <input type="hidden" name="source" value={source} /> : null}
        {paSlug ? <input type="hidden" name="pa" value={paSlug} /> : null}
        {countySlug ? (
          <input type="hidden" name="county" value={countySlug} />
        ) : null}
        {assignee !== "all" ? (
          <input type="hidden" name="assignee" value={assignee} />
        ) : null}
        <div className="relative flex-1">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
            aria-hidden
          />
          <input
            type="search"
            name="q"
            defaultValue={rawQ}
            placeholder="Search name, email, or phone"
            aria-label="Search leads"
            className="border-border bg-background focus:ring-ring h-9 w-full rounded-md border pr-3 pl-9 text-sm focus:ring-2 focus:outline-none"
          />
        </div>
        <button
          type="submit"
          className="bg-primary text-primary-foreground hover:bg-primary/90 h-9 rounded-md px-4 text-sm font-medium"
        >
          Search
        </button>
        {rawQ ? (
          <Link
            href={due ? "/admin/leads?due=1" : `/admin/leads?status=${status}`}
            className="text-muted-foreground hover:text-primary text-xs"
          >
            Clear
          </Link>
        ) : null}
      </form>

      <nav className="mt-6 flex flex-wrap gap-2" aria-label="Filter by status">
        {STATUS_OPTIONS.map((s) => {
          const active = !due && status === s;
          return (
            <Link
              key={s}
              href={`/admin/leads${s === "all" ? "" : `?status=${s}`}`}
              className={`border-border rounded-md border px-3 py-1.5 text-xs font-medium capitalize transition-colors ${
                active
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "hover:bg-secondary"
              }`}
            >
              {s}
            </Link>
          );
        })}
        <Link
          href="/admin/leads?due=1"
          className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
            due
              ? "border-primary/40 bg-primary/10 text-primary"
              : "border-border hover:bg-secondary"
          }`}
        >
          Follow-ups due
        </Link>
      </nav>

      <nav
        className="mt-2 flex flex-wrap items-center gap-2"
        aria-label="Filter by assignee"
      >
        <span className="text-muted-foreground text-xs">Assignee:</span>
        {ASSIGNEE_OPTIONS.map((opt) => {
          const label =
            opt === "all" ? "Anyone" : opt === "me" ? "Mine" : "Unassigned";
          return (
            <Link
              key={opt}
              href={assigneeHref(opt)}
              className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                assignee === opt
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border hover:bg-secondary"
              }`}
            >
              {label}
            </Link>
          );
        })}
      </nav>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="text-base">
            {total} matching {total === 1 ? "lead" : "leads"}
            {totalPages > 1 ? (
              <span className="text-muted-foreground ml-2 text-xs font-normal">
                · page {page} of {totalPages}
              </span>
            ) : null}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {error ? (
            <p className="text-destructive text-sm">{error.message}</p>
          ) : (
            <LeadsTable
              rows={rows}
              status={status}
              tagSuggestions={tagSuggestions}
              fromQuery={currentQuery}
            />
          )}

          {totalPages > 1 ? (
            <nav
              className="border-border mt-6 flex items-center justify-between gap-3 border-t pt-4 text-sm"
              aria-label="Pagination"
            >
              {page > 1 ? (
                <Link
                  href={pageHref(page - 1)}
                  className="border-border hover:bg-secondary inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium"
                  rel="prev"
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                  Previous
                </Link>
              ) : (
                <span aria-hidden />
              )}
              <span className="text-muted-foreground text-xs">
                Showing {from + 1}–{Math.min(to + 1, total)} of {total}
              </span>
              {page < totalPages ? (
                <Link
                  href={pageHref(page + 1)}
                  className="border-border hover:bg-secondary inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium"
                  rel="next"
                >
                  Next
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </Link>
              ) : (
                <span aria-hidden />
              )}
            </nav>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
