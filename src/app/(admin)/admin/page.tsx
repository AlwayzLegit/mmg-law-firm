import Link from "next/link";
import { AlertTriangle, ArrowRight, CheckCircle2, History } from "lucide-react";

import LeadsChart from "@/components/admin/leads-chart";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { requireAdmin } from "@/lib/auth/require-admin";
import { describeAuditAction } from "@/lib/admin/audit-label";
import { actorLabel } from "@/components/admin/content-history";
import { getLeadAnalytics } from "@/lib/data/lead-analytics";
import { getWebAnalytics } from "@/lib/data/web-analytics";
import { getServerSupabase } from "@/lib/supabase/server";

export default async function AdminDashboardPage() {
  const { profile } = await requireAdmin();
  const supabase = await getServerSupabase();

  // Kick off the PostHog traffic query up front so it runs concurrently with
  // the Supabase lead queries below.
  const webPromise = getWebAnalytics();

  // 14-day trend for the at-a-glance sparkline (reuses the analytics
  // aggregator so the dashboard and Analytics page stay consistent).
  const analytics = await getLeadAnalytics(supabase, 14);

  // Lightweight queries — admin role bypasses public-only RLS via the
  // is_admin() policy on leads.
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const since24h = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const since7d = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const since30d = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
  const staleIso = new Date(now - 365 * 24 * 60 * 60 * 1000).toISOString();

  const [
    { count: leads24h },
    { count: leads7d },
    signed30,
    total30,
    { count: dueCount },
    { count: unassignedNew },
    { count: spamToCheck },
    { count: tasksDue },
    { count: pendingTestimonials },
    { count: draftLocationPages },
    { count: stalePages },
    recent,
  ] = await Promise.all([
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .neq("status", "spam")
      .gte("created_at", since24h),
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .neq("status", "spam")
      .gte("created_at", since7d),
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .eq("status", "signed")
      .gte("created_at", since30d),
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .neq("status", "spam")
      .gte("created_at", since30d),
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .not("follow_up_at", "is", null)
      .lte("follow_up_at", nowIso)
      .not("status", "in", "(signed,rejected,spam)"),
    // Open intake not yet owned by anyone.
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .eq("status", "new")
      .is("assigned_to", null),
    // Filed as spam in the last 7 days. Spam sends no phone alert and is hidden in the list, so
    // a real person filed there by mistake is found from here.
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .eq("status", "spam")
      .gte("created_at", since7d),
    // Open tasks that are due now or overdue.
    supabase
      .from("tasks")
      .select("id", { count: "exact", head: true })
      .eq("done", false)
      .not("due_at", "is", null)
      .lte("due_at", nowIso),
    // Testimonials awaiting attorney approval.
    supabase
      .from("testimonials")
      .select("id", { count: "exact", head: true })
      .eq("is_approved", false),
    // City × practice drafts with no local angle written yet.
    supabase
      .from("location_pages")
      .select("id", { count: "exact", head: true })
      .eq("is_published", false)
      .is("local_angle_md", null),
    // Published pages overdue for their 12-month review.
    supabase
      .from("location_pages")
      .select("id", { count: "exact", head: true })
      .eq("is_published", true)
      .or(`last_reviewed_at.is.null,last_reviewed_at.lt.${staleIso}`),
    supabase
      .from("leads")
      .select("id, full_name, phone, county_id, status, created_at")
      .order("created_at", { ascending: false })
      .limit(20),
  ]);

  const conversion =
    total30.count && total30.count > 0
      ? Math.round(((signed30.count ?? 0) / total30.count) * 100)
      : null;

  const web = await webPromise;

  // Recent firm-wide activity (owner-only, like the full audit log).
  type Activity = { id: string; label: string; actor: string; ts: string };
  let activity: Activity[] = [];
  if (profile.role === "owner") {
    const { data: auditRows } = await supabase
      .from("audit_log")
      .select("id, actor_id, action, diff, ts")
      .order("ts", { ascending: false })
      .limit(12);
    const ids = [
      ...new Set((auditRows ?? []).map((r) => r.actor_id).filter(Boolean)),
    ] as string[];
    let names: Record<string, string> = {};
    if (ids.length > 0) {
      const { data: admins } = await supabase
        .from("admin_profiles")
        .select("user_id, full_name")
        .in("user_id", ids);
      names = Object.fromEntries(
        (admins ?? []).map((a) => [a.user_id, a.full_name ?? "Admin"]),
      );
    }
    activity = (auditRows ?? []).map((r) => ({
      id: r.id as string,
      label: describeAuditAction(
        r.action as string,
        (r.diff as Record<string, unknown> | null) ?? null,
      ),
      actor: actorLabel(
        r.actor_id as string | null,
        (r.diff as Record<string, unknown> | null) ?? null,
        new Map(Object.entries(names)),
      ),
      ts: r.ts as string,
    }));
  }

  const [{ count: agentQuestions }, { count: draftsToReview }] = await Promise.all([
    supabase
      .from("agent_questions")
      .select("id", { count: "exact", head: true })
      .eq("status", "open"),
    supabase
      .from("blog_posts")
      .select("id", { count: "exact", head: true })
      .eq("review_status", "needs_review"),
  ]);

  const attention: Array<{ label: string; href: string; count: number }> = [
    {
      label: "question(s) from the content agent",
      href: "/admin/content/agent#questions",
      count: agentQuestions ?? 0,
    },
    {
      label: "agent draft(s) awaiting your review",
      href: "/admin/content/blog?status=needs_review",
      count: draftsToReview ?? 0,
    },
    {
      label: "task(s) due or overdue",
      href: "/admin/today",
      count: tasksDue ?? 0,
    },
    {
      label: "follow-up(s) due",
      href: "/admin/leads?due=1",
      count: dueCount ?? 0,
    },
    {
      label: "unassigned new lead(s)",
      href: "/admin/leads?status=new&assignee=unassigned",
      count: unassignedNew ?? 0,
    },
    {
      label: "filed as spam this week, check none is a real person",
      href: "/admin/leads?status=spam",
      count: spamToCheck ?? 0,
    },
    {
      label: "testimonial(s) awaiting approval",
      href: "/admin/content/testimonials",
      count: pendingTestimonials ?? 0,
    },
    {
      label: "city × practice draft(s) need a local angle",
      href: "/admin/content/location-pages?needs=angle",
      count: draftLocationPages ?? 0,
    },
    {
      label: "published page(s) overdue for review",
      href: "/admin/content/pages",
      count: stalePages ?? 0,
    },
  ].filter((a) => a.count > 0);

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <h1 className="font-display text-2xl font-medium tracking-tight">
          Dashboard
        </h1>
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="New leads (24h)" value={leads24h ?? 0} />
        <StatCard label="New leads (7d)" value={leads7d ?? 0} />
        <StatCard
          label="Signed (30d)"
          value={signed30.count ?? 0}
          sub={total30.count ? `${total30.count} total` : null}
        />
        <StatCard
          label="Conversion (30d)"
          value={conversion === null ? "—" : `${conversion}%`}
        />
      </div>

      <Card className="mt-6">
        <CardHeader className="flex flex-row items-baseline justify-between gap-3">
          <CardTitle className="text-base">Website traffic</CardTitle>
          {web.configured && web.hasData ? (
            <span className="text-muted-foreground text-xs">last 30 days</span>
          ) : null}
        </CardHeader>
        <CardContent>
          {!web.configured ? (
            <div className="text-muted-foreground text-sm">
              <p>
                Traffic stats aren&apos;t connected yet. Set{" "}
                <code className="bg-secondary rounded px-1 py-0.5 text-xs">
                  POSTHOG_PERSONAL_API_KEY
                </code>{" "}
                and{" "}
                <code className="bg-secondary rounded px-1 py-0.5 text-xs">
                  POSTHOG_PROJECT_ID
                </code>{" "}
                in the environment to read pageviews and visitors from PostHog.
              </p>
            </div>
          ) : !web.hasData ? (
            <p className="text-muted-foreground text-sm">
              No pageviews recorded yet. Capture is already wired into the site
              — once it&apos;s live and receiving visitors, traffic shows up
              here.
            </p>
          ) : (
            <div className="grid gap-6">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <MiniStat label="Visitors (7d)" value={web.visitors7} />
                <MiniStat label="Pageviews (7d)" value={web.pageviews7} />
                <MiniStat label="Visitors (30d)" value={web.visitors30} />
                <MiniStat label="Pageviews (30d)" value={web.pageviews30} />
              </div>

              <div>
                <p className="text-muted-foreground mb-2 text-xs font-medium tracking-[0.18em] uppercase">
                  Pageviews — last 14 days
                </p>
                <LeadsChart data={web.daily} />
              </div>

              <div className="grid gap-6 sm:grid-cols-2">
                <RankList title="Top pages" rows={web.topPages} />
                <RankList title="Top referrers" rows={web.topReferrers} />
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            {attention.length > 0 ? (
              <AlertTriangle className="text-warning h-4 w-4" aria-hidden />
            ) : (
              <CheckCircle2 className="text-success h-4 w-4" aria-hidden />
            )}
            Needs attention
          </CardTitle>
        </CardHeader>
        <CardContent>
          {attention.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              All clear — no follow-ups due, leads are assigned, and content is
              up to date.
            </p>
          ) : (
            <ul className="divide-border divide-y">
              {attention.map((a) => (
                <li key={a.href}>
                  <Link
                    href={a.href}
                    className="hover:bg-secondary/50 -mx-2 flex items-center justify-between gap-3 rounded-md px-2 py-2.5 text-sm transition-colors"
                  >
                    <span>
                      <span className="text-foreground font-semibold">
                        {a.count}
                      </span>{" "}
                      <span className="text-muted-foreground">{a.label}</span>
                    </span>
                    <ArrowRight
                      className="text-muted-foreground h-3.5 w-3.5"
                      aria-hidden
                    />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader className="flex flex-row items-baseline justify-between gap-3">
          <CardTitle className="text-base">Leads — last 14 days</CardTitle>
          <Link
            href="/admin/analytics"
            className="text-muted-foreground hover:text-primary text-xs"
          >
            Full analytics →
          </Link>
        </CardHeader>
        <CardContent>
          <LeadsChart data={analytics.daily} />
        </CardContent>
      </Card>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Recent leads</CardTitle>
        </CardHeader>
        <CardContent>
          {recent.error ? (
            <p className="text-destructive text-sm">
              Couldn&apos;t load leads: {recent.error.message}
            </p>
          ) : !recent.data || recent.data.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No leads yet — once submissions come in via the public form
              they&apos;ll appear here.
            </p>
          ) : (
            <ul className="divide-border divide-y">
              {recent.data.map((l) => (
                <li
                  key={l.id}
                  className="flex items-center justify-between gap-4 py-3 text-sm"
                >
                  <div className="min-w-0">
                    <Link
                      href={`/admin/leads/${l.id}`}
                      className="hover:text-primary font-medium"
                    >
                      {l.full_name}
                    </Link>
                    <p className="text-muted-foreground truncate text-xs">
                      {l.phone}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 text-xs">
                    <span className="bg-secondary rounded-md px-2 py-0.5 capitalize">
                      {l.status}
                    </span>
                    <time
                      dateTime={l.created_at}
                      className="text-muted-foreground"
                    >
                      {new Date(l.created_at).toLocaleString("en-US", {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </time>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {profile.role === "owner" ? (
        <Card className="mt-6">
          <CardHeader className="flex flex-row items-baseline justify-between gap-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <History className="h-4 w-4" aria-hidden />
              Recent activity
            </CardTitle>
            <Link
              href="/admin/audit"
              className="text-muted-foreground hover:text-primary text-xs"
            >
              Full audit log →
            </Link>
          </CardHeader>
          <CardContent>
            {activity.length === 0 ? (
              <p className="text-muted-foreground text-sm">No activity yet.</p>
            ) : (
              <ul className="divide-border divide-y">
                {activity.map((a) => (
                  <li
                    key={a.id}
                    className="flex items-center justify-between gap-3 py-2.5 text-sm"
                  >
                    <span className="min-w-0">
                      <span className="text-foreground">{a.label}</span>{" "}
                      <span className="text-muted-foreground text-xs">
                        · {a.actor}
                      </span>
                    </span>
                    <time
                      dateTime={a.ts}
                      className="text-muted-foreground flex-none text-xs"
                    >
                      {new Date(a.ts).toLocaleString("en-US", {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </time>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function MiniStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="border-border rounded-lg border p-4">
      <p className="text-muted-foreground text-xs font-medium tracking-[0.14em] uppercase">
        {label}
      </p>
      <p className="font-display mt-1 text-2xl font-medium tracking-tight">
        {value.toLocaleString("en-US")}
      </p>
    </div>
  );
}

function RankList({
  title,
  rows,
}: {
  title: string;
  rows: Array<{ label: string; count: number }>;
}) {
  return (
    <div>
      <p className="text-muted-foreground mb-2 text-xs font-medium tracking-[0.18em] uppercase">
        {title}
      </p>
      {rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">No data.</p>
      ) : (
        <ul className="divide-border divide-y">
          {rows.map((r) => (
            <li
              key={r.label}
              className="flex items-center justify-between gap-3 py-2 text-sm"
            >
              <span className="text-foreground truncate" title={r.label}>
                {r.label}
              </span>
              <span className="text-muted-foreground flex-none font-medium">
                {r.count.toLocaleString("en-US")}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function StatCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string | number;
  sub?: string | null;
}) {
  return (
    <Card>
      <CardContent className="pt-6">
        <p className="text-muted-foreground text-xs font-medium tracking-[0.18em] uppercase">
          {label}
        </p>
        <p className="font-display mt-2 text-3xl font-medium tracking-tight">
          {value}
        </p>
        {sub ? (
          <p className="text-muted-foreground mt-1 text-xs">{sub}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
