/**
 * "Delete personal data" for one enquiry (audit MMG-M19). An owner uses it when
 * a person asks the firm to delete what it holds on them (the site publishes a
 * CCPA page). The lead row stays, so counts, dates, status and the audit trail
 * still add up, but every field that names, reaches or describes the person is
 * blanked, on the lead and on any duplicate merged into it, together with the
 * notes, messages and task titles written about them. The caller runs
 * scrubLeadReplyData (src/lib/leads/replies/privacy.ts) first, for held mail,
 * sorting reasons and the other lead reply tables.
 *
 * Not reached from here, and listed for the owner instead: the Supabase safety
 * export and other backups, held copies in R2 (they expire after 7 days), the
 * row on the Crew's Leads board and anything already sent by email. The audit
 * rows are kept as they are.
 *
 * Works on either database: it only uses from().select/update with eq and in,
 * which the Supabase client and the D1 client both answer.
 */

/** The word the owner types to confirm. */
export const CONFIRM_WORD = "DELETE";

export const DELETED_NAME = "Personal data deleted";
export const DELETED_TEXT = "Removed: personal data deleted on request.";

/** The lead columns that are blanked, with the value each one gets. */
export const ANONYMIZED_LEAD_FIELDS = {
  full_name: DELETED_NAME,
  email: null,
  phone: "",
  preferred_contact: null,
  incident_date: null,
  description: null,
  injured: null,
  consent_ip: null,
  source_url: null,
  landing_url: null,
  referrer: null,
  gclid: null,
  user_agent: null,
  rejection_reason: null,
  intake: {},
} as const;

export type AnonymizeResult =
  | { ok: true; leads: number }
  | { ok: false; error: string };

type Answer = { data?: unknown; error: { message: string } | null };
export type AnonymizeQuery = PromiseLike<Answer> & {
  eq(column: string, value: unknown): AnonymizeQuery;
  in(column: string, values: readonly unknown[]): AnonymizeQuery;
};
type Table = {
  select(columns: string): AnonymizeQuery;
  update(values: Record<string, unknown>): AnonymizeQuery;
};
export type AnonymizeClient = { from(table: string): Table };

/** Blanks the person's data on a lead and its merged duplicates. Never throws. */
export async function anonymizeLeadWith(
  db: AnonymizeClient,
  leadId: string,
): Promise<AnonymizeResult> {
  try {
    const dupes = await db.from("leads").select("id").eq("merged_into", leadId);
    if (dupes.error) return { ok: false, error: dupes.error.message };
    const ids = [
      leadId,
      ...((dupes.data as { id: string }[] | null) ?? []).map((r) => r.id),
    ];

    const steps: [string, Record<string, unknown>, string][] = [
      ["leads", { ...ANONYMIZED_LEAD_FIELDS }, "id"],
      ["lead_notes", { body: DELETED_TEXT }, "lead_id"],
      ["lead_messages", { body: DELETED_TEXT, subject: null }, "lead_id"],
      ["tasks", { title: DELETED_TEXT }, "lead_id"],
    ];
    for (const [table, values, column] of steps) {
      const { error } = await db.from(table).update(values).in(column, ids);
      if (error) return { ok: false, error: `${table}: ${error.message}` };
    }
    return { ok: true, leads: ids.length };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "unknown" };
  }
}
