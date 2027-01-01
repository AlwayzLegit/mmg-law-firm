import {
  canDownloadLeads,
  leadDownloadRefused,
  requireAdmin,
} from "@/lib/auth/require-admin";
import { logAudit } from "@/lib/audit";
import {
  buildConversionRows,
  monthBounds,
  previousMonth,
  toCsv,
  type ConversionLead,
  type StatusChange,
} from "@/lib/ads/offline-conversions";
import { getServerSupabase } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ID_CHUNK = 50;
// The detail page, the board and the kanban write status_change; the leads table's bulk action writes bulk_status_change.
const STATUS_ACTIONS = ["status_change", "bulk_status_change"];

/**
 * GET /admin/leads/ads-conversions?month=YYYY-MM (OPS-662).
 *
 * CSV for owners and staff in Google Ads' offline click conversion import format:
 * Google Click ID, Conversion Name, Conversion Time. Leads with a click id
 * whose status changed to qualified or signed inside the month (UTC). Nothing
 * personal is read: the leads query selects id, gclid, status and merged_into.
 */
export async function GET(req: Request): Promise<Response> {
  const { user, profile } = await requireAdmin();
  if (!canDownloadLeads(profile.role)) return leadDownloadRefused();

  const url = new URL(req.url);
  const month = url.searchParams.get("month") ?? previousMonth();
  const bounds = monthBounds(month);
  if (!bounds) {
    return new Response("Bad month: use YYYY-MM, for example 2026-12.", {
      status: 400,
      headers: { "cache-control": "no-store" },
    });
  }

  const supabase = await getServerSupabase();

  const { data: changeData, error: changeError } = await supabase
    .from("audit_log")
    .select("entity_id, diff, ts")
    .eq("entity", "leads")
    .in("action", STATUS_ACTIONS)
    .gte("ts", bounds.start)
    .lt("ts", bounds.end)
    .order("ts", { ascending: true })
    .limit(5000);
  if (changeError) {
    return new Response(
      "Export failed: the status changes could not be read.",
      {
        status: 500,
        headers: { "cache-control": "no-store" },
      },
    );
  }
  const changes = (changeData ?? []) as unknown as StatusChange[];

  const ids = [
    ...new Set(
      changes.map((c) => c.entity_id).filter((id): id is string => !!id),
    ),
  ];
  const leads: ConversionLead[] = [];
  // D1 allows few bound values per statement: read the leads in small groups.
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data: leadData, error: leadError } = await supabase
      .from("leads")
      .select("id, gclid, status, merged_into")
      .in("id", ids.slice(i, i + ID_CHUNK))
      .not("gclid", "is", null);
    if (leadError) {
      return new Response("Export failed: the leads could not be read.", {
        status: 500,
        headers: { "cache-control": "no-store" },
      });
    }
    leads.push(...((leadData ?? []) as unknown as ConversionLead[]));
  }

  const rows = buildConversionRows(changes, leads, month);

  // No click ids in the log, only the month and the row count.
  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: null,
    action: "ads_conversions_export",
    diff: { month, rows: rows.length },
  });

  return new Response(toCsv(rows), {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="mmg-google-ads-conversions-${month}.csv"`,
      "cache-control": "no-store",
    },
  });
}
