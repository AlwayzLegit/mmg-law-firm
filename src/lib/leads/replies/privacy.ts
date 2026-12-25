/**
 * "Delete personal data" for the lead reply tables (migrations/d1/0003_lead_replies.sql). The
 * owner's deletion in src/lib/leads/anonymize.ts blanks the enquiry, its notes, messages and
 * tasks; this file does the same for what the automatic replies keep about the same person,
 * on the enquiry and on every duplicate merged into it:
 *
 *   lead_mail_held    the sender address, the address it was sent to, the subject, the body and
 *                     the message id are blanked, resolved rows included, and a row still open
 *                     is closed as dismissed so it leaves the Inbox page. Held mail that named
 *                     no enquiry but came from the person's own address is treated the same.
 *   lead_triage       the reasons (a death, a minor, an attorney...) describe the person, so the
 *                     list is emptied. A wait for approval ends as dropped: there is nothing
 *                     left to approve.
 *   audit_log         the two sorting entries repeat those reasons in their diff; the diff is
 *                     emptied. The entries themselves stay, like every other audit row.
 *   lead_auto_notes   the 24 hour rule keeps a hash of the address. A hash of an address can be
 *                     matched to the address, so the rows are deleted.
 *   lead_messages     an inbound email's provider_id is the sender's Message-ID, which can name
 *                     their mail domain. It is cleared.
 *   lead_inbox_state  the unread count goes to 0.
 *
 * lead_reply_keys holds a random key only and is left alone. lead_reply_settings is the firm's.
 *
 * It must run BEFORE the enquiry itself is blanked, because it reads the enquiry's email address
 * to find the rows that carry it. All writes go in one batch: either every table is done or
 * none is, and running it again changes nothing.
 */
import { DELETED_TEXT } from "@/lib/leads/anonymize";

import { rows, sha256Hex, type Db } from "./store";
import { LEAD_REPLY_TABLES } from "./tables";

export type ScrubResult =
  | { ok: true; held: number; state: "done" | "no-tables" }
  | { ok: false; error: string };

const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

export async function scrubReplyDataWith(
  db: Db,
  leadId: string,
  userId: string,
  now: Date = new Date(),
): Promise<ScrubResult> {
  try {
    // A database without the migration holds none of this (production before go-live).
    const have = await rows<{ name: string }>(
      db,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${marks(LEAD_REPLY_TABLES.length)})`,
      ...LEAD_REPLY_TABLES,
    );
    if (have.length === 0) return { ok: true, held: 0, state: "no-tables" };

    const leads = await rows<{ id: string; email: string | null }>(
      db,
      "SELECT id, email FROM leads WHERE id = ? OR merged_into = ?",
      leadId,
      leadId,
    );
    const ids = [...new Set([leadId, ...leads.map((l) => l.id)])];
    const emails = [
      ...new Set(leads.map((l) => (l.email ?? "").trim().toLowerCase()).filter(Boolean)),
    ];
    const keys = await Promise.all(emails.map((e) => sha256Hex(e)));

    const inIds = `lead_id IN (${marks(ids.length)})`;
    const heldWhere = emails.length
      ? `(${inIds} OR lower(from_address) IN (${marks(emails.length)}))`
      : inIds;
    const notesWhere = keys.length ? `(${inIds} OR email_key IN (${marks(keys.length)}))` : inIds;
    const at = now.toISOString();

    const counted = await rows<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n FROM lead_mail_held WHERE ${heldWhere} AND body <> ?`,
      ...ids,
      ...emails,
      DELETED_TEXT,
    );

    await db.batch([
      db
        .prepare(
          `UPDATE lead_mail_held
           SET from_address = '', to_address = '', subject = NULL, body = ?, message_id = NULL,
               resolved_at = COALESCE(resolved_at, ?), resolved_by = COALESCE(resolved_by, ?),
               resolution = COALESCE(resolution, 'dismissed')
           WHERE ${heldWhere}`,
        )
        .bind(DELETED_TEXT, at, userId, ...ids, ...emails),
      db
        .prepare(
          `UPDATE lead_triage
           SET reasons = '[]',
               approval_by = CASE WHEN approval = 'pending' THEN ? ELSE approval_by END,
               approval_at = CASE WHEN approval = 'pending' THEN ? ELSE approval_at END,
               approval = CASE WHEN approval = 'pending' THEN 'dropped' ELSE approval END
           WHERE ${inIds}`,
        )
        .bind(userId, at, ...ids),
      db
        .prepare(
          `UPDATE audit_log SET diff = '{}'
           WHERE entity = 'leads' AND action IN ('lead_sorted', 'sorted_spam') AND entity_id IN (${marks(ids.length)})`,
        )
        .bind(...ids),
      db.prepare(`DELETE FROM lead_auto_notes WHERE ${notesWhere}`).bind(...ids, ...keys),
      db
        .prepare(
          `UPDATE lead_messages SET provider_id = NULL
           WHERE direction = 'inbound' AND channel = 'email' AND ${inIds}`,
        )
        .bind(...ids),
      db.prepare(`UPDATE lead_inbox_state SET unread = 0 WHERE ${inIds}`).bind(...ids),
    ]);
    return { ok: true, held: Number(counted[0]?.n ?? 0), state: "done" };
  } catch {
    // No detail: a database error can quote a value.
    return { ok: false, error: "The held mail and sorting data could not be deleted." };
  }
}
