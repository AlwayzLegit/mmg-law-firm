import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The Google Ads lead feed: which stored enquiries came from a Google ad.
 *
 * The public site sends Google no advertising signal from the browser (ad
 * storage is denied and the CSP names no advertising host, see
 * src/lib/analytics/google-init.ts and src/proxy.ts). So Google Ads cannot
 * count leads with a tag. It can still be told afterwards: a visitor who
 * arrives from an ad carries a click id (gclid), the lead form stores it with
 * the enquiry (src/lib/analytics/attribution.ts), and Google Ads fetches this
 * feed on a schedule and matches each click id to its own click.
 *
 * What leaves the site: the click id Google issued, the time the enquiry was
 * stored, and one fixed conversion name. No name, phone, email, description
 * or address of the visitor, and no row for an enquiry with no click id.
 */

/** Must equal the conversion action's name in Google Ads, letter for letter. */
export const ADS_CONVERSION_NAME = "Website Lead - Stored Enquiry";

/** Google Ads matches a conversion to a click for at most 90 days. */
export const ADS_FEED_WINDOW_DAYS = 90;

/** More rows than a solo practice stores in 90 days; a ceiling, not a page size. */
export const ADS_FEED_MAX_ROWS = 5000;

export const ADS_FEED_COLUMNS = [
  "Google Click ID",
  "Conversion Name",
  "Conversion Time",
] as const;

/**
 * A click id is URL-safe base64. The form takes it from the page address, so a
 * visitor can put anything there: a value with any other character (a comma, a
 * quote, a line break, a formula) is not a click id and never reaches the file.
 */
const CLICK_ID = /^[A-Za-z0-9_-]{10,200}$/;

export type ConversionRow = { gclid: string; convertedAt: string };

/** "2026-12-14T17:05:09.123Z" as "2026-12-14 17:05:09+0000", or null. */
export function conversionTime(iso: string): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const s = new Date(ms).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 19)}+0000`;
}

/**
 * Stored enquiries of the last 90 days that carry a click id, oldest first.
 * Spam is left out, and so is a row merged into another lead (the lead it was
 * merged into stands for both). Google drops a conversion it already has (same
 * click id, name and time), so the same row may be served on every fetch.
 */
export async function findConversionRows(
  supabase: SupabaseClient,
  now = Date.now(),
): Promise<ConversionRow[]> {
  const since = new Date(
    now - ADS_FEED_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const { data, error } = await supabase
    .from("leads")
    .select("gclid, created_at")
    .not("gclid", "is", null)
    .neq("status", "spam")
    .is("merged_into", null)
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .limit(ADS_FEED_MAX_ROWS);
  if (error) throw new Error(`ads feed query failed: ${error.message}`);

  const rows: ConversionRow[] = [];
  for (const r of (data ?? []) as Array<{
    gclid: unknown;
    created_at: unknown;
  }>) {
    if (typeof r.gclid !== "string" || !CLICK_ID.test(r.gclid)) continue;
    if (typeof r.created_at !== "string") continue;
    const convertedAt = conversionTime(r.created_at);
    if (convertedAt) rows.push({ gclid: r.gclid, convertedAt });
  }
  return rows;
}

/**
 * The file Google Ads reads: a header line, then one line per conversion.
 * Every time carries its own UTC offset, so no time zone line is needed and
 * the first line is the header (Google Ads Data Manager requires that). No
 * cell needs quoting: the click id pattern, the fixed name and the time format
 * hold no comma, quote or line break.
 */
export function renderConversionCsv(rows: ConversionRow[]): string {
  const lines = [ADS_FEED_COLUMNS.join(",")];
  for (const r of rows) {
    lines.push(`${r.gclid},${ADS_CONVERSION_NAME},${r.convertedAt}`);
  }
  return `${lines.join("\r\n")}\r\n`;
}
