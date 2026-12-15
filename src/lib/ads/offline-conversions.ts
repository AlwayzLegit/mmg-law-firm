/**
 * Google Ads offline click conversion file (OPS-662).
 *
 * The owner downloads one file a month from /admin/leads and uploads it in
 * Google Ads, Goals, Uploads. The file holds three columns and nothing else:
 * Google Click ID, Conversion Name and Conversion Time. No name, phone, email
 * or message is read or written here (data minimisation). No API key is held:
 * the owner's upload is the only thing that sends data to Google.
 *
 * Standard: Google Ads offline click conversion import (the template headers
 * "Google Click ID", "Conversion Name", "Conversion Time"). Every cell goes
 * through csvCell (audit MMG-M6, CSV formula guard).
 */
import { csvCell } from "@/lib/csv";

export const CONVERSION_HEADER = [
  "Google Click ID",
  "Conversion Name",
  "Conversion Time",
] as const;

export type ConversionName = "Qualified enquiry" | "Signed case";

const NAME_FOR_STATUS: Record<string, ConversionName> = {
  qualified: "Qualified enquiry",
  signed: "Signed case",
};

/** One status_change row of audit_log, as far as this file needs it. */
export type StatusChange = {
  entity_id: string | null;
  diff: unknown;
  ts: string;
};

/** One lead, as far as this file needs it. */
export type ConversionLead = {
  id: string;
  gclid: string | null;
  status: string | null;
  merged_into: string | null;
};

export type ConversionRow = {
  gclid: string;
  name: ConversionName;
  time: string;
};

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** UTC bounds of a YYYY-MM month: [start, end). Null when the text is not a month. */
export function monthBounds(
  month: string,
): { start: string; end: string } | null {
  const m = MONTH.exec(month);
  if (!m) return null;
  const year = Number(m[1]);
  const mon = Number(m[2]);
  const start = new Date(Date.UTC(year, mon - 1, 1));
  const end = new Date(Date.UTC(year, mon, 1));
  return { start: start.toISOString(), end: end.toISOString() };
}

/** The month before `now`, as YYYY-MM in UTC. */
export function previousMonth(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** yyyy-MM-dd HH:mm:ss+0000: the offset is in the cell, so no account time zone matters. */
export function formatConversionTime(ts: string): string | null {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const iso = d.toISOString(); // 2026-12-14T20:44:00.000Z
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}+0000`;
}

function targetStatus(diff: unknown): string | null {
  if (!diff || typeof diff !== "object") return null;
  const to = (diff as { to?: unknown }).to;
  return typeof to === "string" ? to : null;
}

/**
 * Rows for the file. A lead appears at most once per conversion name: the
 * first status_change to that status inside the month. Leads without a click
 * id, spam leads and leads merged into another lead are left out.
 */
export function buildConversionRows(
  changes: StatusChange[],
  leads: ConversionLead[],
  month: string,
): ConversionRow[] {
  const bounds = monthBounds(month);
  if (!bounds) return [];
  const byId = new Map(leads.map((l) => [l.id, l]));

  const sorted = [...changes].sort(
    (a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime(),
  );

  const seen = new Set<string>();
  const out: ConversionRow[] = [];
  for (const change of sorted) {
    if (!change.entity_id) continue;
    const name = NAME_FOR_STATUS[targetStatus(change.diff) ?? ""];
    if (!name) continue;
    const at = new Date(change.ts).getTime();
    if (
      Number.isNaN(at) ||
      at < new Date(bounds.start).getTime() ||
      at >= new Date(bounds.end).getTime()
    ) {
      continue;
    }
    const lead = byId.get(change.entity_id);
    const gclid = lead?.gclid?.trim();
    if (!lead || !gclid) continue;
    if (lead.status === "spam" || lead.merged_into) continue;
    const key = `${lead.id}|${name}`;
    if (seen.has(key)) continue;
    const time = formatConversionTime(change.ts);
    if (!time) continue;
    seen.add(key);
    out.push({ gclid, name, time });
  }
  return out;
}

export function toCsv(rows: ConversionRow[]): string {
  const lines = [CONVERSION_HEADER.join(",")];
  for (const r of rows) {
    lines.push([csvCell(r.gclid), csvCell(r.name), csvCell(r.time)].join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}
