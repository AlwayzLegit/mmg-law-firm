/**
 * The instant note (docs/lead-replies.md): one fixed acknowledgement, sent by email the moment a
 * new enquiry is stored. No model writes any of it and nothing the person typed goes into it, so
 * the same words reach everyone.
 *
 * What it says: the message was received, someone from the firm will be in touch, and the firm's
 * phone number. What it never says: legal advice, a deadline or a time, a promise to take the
 * case. It says that contacting the firm does not create an attorney-client relationship. The
 * usual advertising and general disclaimer footer follows (renderClientEmailHtml).
 *
 * The rules, each tested in instant-note.test.ts:
 *   - only while LEAD_INSTANT_NOTE_SINCE holds a time, and only to an enquiry created at or
 *     after that time (an older enquiry never gets one, whatever calls this)
 *   - never to an enquiry whose status is spam (the form's spam check or sorting)
 *   - only with an email address
 *   - one note per email address per 24 hours, claimed in one statement so two enquiries
 *     arriving together cannot both win
 *   - off the production site, only to an address on the test list (flags.ts)
 *   - every send is a lead_messages row (author empty: no person sent it) and an audit entry
 *
 * It does not mark the enquiry as answered: the 15 minute call-back clock keeps running until
 * a person replies.
 *
 * Never throws. Pure logic with injected dependencies.
 */
import { FIRM } from "@/lib/constants";
import { renderClientEmailHtml } from "@/lib/email/client-email";

import { auditRow, first, run, sha256Hex, type Db } from "./store";

export const NOTE_WINDOW_MS = 24 * 60 * 60 * 1000;

export const INSTANT_NOTE_SUBJECT = `We received your message: ${FIRM.legalName}`;

export const INSTANT_NOTE_BODY = [
  `Thank you for contacting ${FIRM.legalName}.`,
  "",
  "We received your message, and someone from the firm will be in touch with you.",
  "",
  `If you would like to speak with us before then, please call ${FIRM.phone}.`,
  "",
  "This is an automatic confirmation that your message arrived. It is not legal advice. Contacting the firm, or receiving this confirmation, does not create an attorney-client relationship.",
].join("\n");

export function instantNoteHtml(): string {
  return renderClientEmailHtml(INSTANT_NOTE_BODY);
}

export type NoteSkip =
  | "off"
  | "no-lead"
  | "before-switch-on"
  | "spam"
  | "no-email"
  | "staging-recipient-not-allowed"
  | "recent-note";

export type NoteResult =
  | { sent: true }
  | { sent: false; skipped: NoteSkip }
  | { sent: false; failed: true };

export type NoteDeps = {
  db: Db;
  /** The switch-on time (LEAD_INSTANT_NOTE_SINCE), or null when the note is off. */
  since: Date | null;
  /** The staging guard: may this site write to this address? */
  recipientAllowed(email: string): boolean | Promise<boolean>;
  send(mail: {
    to: string;
    subject: string;
    html: string;
    replyTo: string;
  }): Promise<{ ok: boolean; id?: string; error?: string }>;
  /** The Reply-To of this enquiry: its inbox address when the inbox is on, else the intake address. */
  replyTo(leadId: string): Promise<string>;
};

export async function sendInstantNoteWith(
  deps: NoteDeps,
  leadId: string,
  now: Date = new Date(),
): Promise<NoteResult> {
  const { db } = deps;
  try {
    if (!deps.since) return { sent: false, skipped: "off" };

    // Read again from the database: the status may have been set by sorting a moment ago.
    const lead = await first<{ email: string | null; status: string; created_at: string }>(
      db,
      "SELECT email, status, created_at FROM leads WHERE id = ?",
      leadId,
    );
    if (!lead) return { sent: false, skipped: "no-lead" };
    const created = new Date(lead.created_at).getTime();
    if (!Number.isFinite(created) || created < deps.since.getTime())
      return { sent: false, skipped: "before-switch-on" };
    if (lead.status === "spam") return { sent: false, skipped: "spam" };
    const email = (lead.email ?? "").trim().toLowerCase();
    if (!email) return { sent: false, skipped: "no-email" };

    if (!(await deps.recipientAllowed(email))) {
      await auditRow(db, {
        entity: "leads",
        entityId: leadId,
        action: "instant_note_skipped",
        diff: { reason: "staging-recipient-not-allowed" },
      });
      return { sent: false, skipped: "staging-recipient-not-allowed" };
    }

    // The 24 hour rule. One statement: the row is written only when no other note for this
    // address is younger than 24 hours, so two enquiries at once cannot both claim it.
    const emailKey = await sha256Hex(email);
    const claimId = crypto.randomUUID();
    const claimed = await run(
      db,
      `INSERT INTO lead_auto_notes (id, lead_id, email_key, created_at)
       SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM lead_auto_notes WHERE email_key = ? AND created_at > ?
       )`,
      claimId,
      leadId,
      emailKey,
      now.toISOString(),
      emailKey,
      new Date(now.getTime() - NOTE_WINDOW_MS).toISOString(),
    );
    if (claimed === 0) return { sent: false, skipped: "recent-note" };

    let sent: { ok: boolean; id?: string; error?: string };
    try {
      sent = await deps.send({
        to: email,
        subject: INSTANT_NOTE_SUBJECT,
        html: instantNoteHtml(),
        replyTo: await deps.replyTo(leadId),
      });
    } catch {
      sent = { ok: false, error: "send threw" };
    }

    if (!sent.ok) {
      // Give the claim back, so the person's next enquiry can still be acknowledged.
      await run(db, "DELETE FROM lead_auto_notes WHERE id = ?", claimId);
    }
    await run(
      db,
      `INSERT INTO lead_messages (lead_id, channel, direction, author_id, subject, body, status, provider_id, error, created_at)
       VALUES (?, 'email', 'outbound', NULL, ?, ?, ?, ?, ?, ?)`,
      leadId,
      INSTANT_NOTE_SUBJECT,
      INSTANT_NOTE_BODY,
      sent.ok ? "sent" : "failed",
      sent.ok ? (sent.id ?? null) : null,
      sent.ok ? null : "The automatic confirmation failed to send.",
      now.toISOString(),
    );
    await auditRow(db, {
      entity: "leads",
      entityId: leadId,
      action: sent.ok ? "instant_note_sent" : "instant_note_failed",
      diff: { channel: "email" },
    });
    return sent.ok ? { sent: true } : { sent: false, failed: true };
  } catch {
    console.warn("[lead-replies] instant note not sent");
    return { sent: false, failed: true };
  }
}
