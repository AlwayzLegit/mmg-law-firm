/**
 * The approval queue (docs/lead-replies.md). An enquiry sorted as important waits here with the
 * reason it was flagged. Its reply draft goes out only when an owner or a staff member presses
 * Approve and send (or edits it, then sends). Drop ends it with nothing sent.
 *
 * Who is told: the desk's phones (one push, no name and no text) and the email addresses an
 * owner listed in Settings (none by default). A reminder goes out once when an enquiry has
 * waited 15 minutes and once at 60 minutes, the two marks the call-back clock already uses
 * (src/lib/leads/sla.ts), from the same cron run.
 *
 * Pure logic with injected dependencies. Nothing here sends a message to an enquirer.
 */
import { SLA_TARGET_MINUTES, SLA_WARN_MINUTES } from "@/lib/leads/sla";

import {
  REASON_LABELS,
  isImportantReason,
  type ImportantReason,
} from "./sorting-rules";
import { auditRow, first, rows, run, type Db } from "./store";

export const APPROVALS_PATH = "/admin/leads/approvals";

export type Role = "owner" | "staff" | "intake";

/** Only owners and staff approve, edit or drop a flagged reply. */
export function canApprove(role: Role | string | null | undefined): boolean {
  return role === "owner" || role === "staff";
}

export const NOT_APPROVER =
  "This enquiry needs approval. Only an owner or a staff member can send or drop its reply.";

export type PendingApproval = {
  leadId: string;
  fullName: string;
  reasons: ImportantReason[];
  source: "rules" | "model";
  waitingSince: string;
};

function readReasons(json: string): ImportantReason[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter(isImportantReason) : [];
  } catch {
    return [];
  }
}

export function reasonWords(reasons: readonly ImportantReason[]): string[] {
  return reasons.map((r) => REASON_LABELS[r]);
}

/** Flagged enquiries still waiting, longest wait first. Spam and merged enquiries are left out. */
export async function listPending(db: Db, limit = 50): Promise<PendingApproval[]> {
  const found = await rows<{
    lead_id: string;
    full_name: string;
    reasons: string;
    source: "rules" | "model";
    created_at: string;
  }>(
    db,
    `SELECT t.lead_id, l.full_name, t.reasons, t.source, t.created_at
     FROM lead_triage t JOIN leads l ON l.id = t.lead_id
     WHERE t.approval = 'pending' AND l.status <> 'spam' AND l.merged_into IS NULL
     ORDER BY t.created_at ASC LIMIT ?`,
    limit,
  );
  return found.map((r) => ({
    leadId: r.lead_id,
    fullName: r.full_name,
    reasons: readReasons(r.reasons),
    source: r.source,
    waitingSince: r.created_at,
  }));
}

export async function pendingCount(db: Db): Promise<number> {
  try {
    const row = await first<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n FROM lead_triage t JOIN leads l ON l.id = t.lead_id
       WHERE t.approval = 'pending' AND l.status <> 'spam' AND l.merged_into IS NULL`,
    );
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** True while this enquiry waits for an approver. False on any error (no table, no row). */
export async function isPending(db: Db, leadId: string): Promise<boolean> {
  try {
    const row = await first<{ approval: string | null }>(
      db,
      "SELECT approval FROM lead_triage WHERE lead_id = ?",
      leadId,
    );
    return row?.approval === "pending";
  } catch {
    return false;
  }
}

/**
 * Ends the wait once: 'sent' when a reply went out, 'dropped' when the approver dropped it.
 * True when this call changed it. The audit entry names who decided.
 */
export async function closeApproval(
  db: Db,
  input: { leadId: string; outcome: "sent" | "dropped"; userId: string },
  now: Date = new Date(),
): Promise<boolean> {
  const changed = await run(
    db,
    "UPDATE lead_triage SET approval = ?, approval_by = ?, approval_at = ? WHERE lead_id = ? AND approval = 'pending'",
    input.outcome,
    input.userId,
    now.toISOString(),
    input.leadId,
  );
  if (changed === 0) return false;
  await auditRow(db, {
    actorId: input.userId,
    entity: "leads",
    entityId: input.leadId,
    action: input.outcome === "sent" ? "approval_sent" : "approval_dropped",
  });
  return true;
}

// ── Alerts ──────────────────────────────────────────────────────────────────

export type ApprovalMail = { to: string; subject: string; html: string };

export type AlertDeps = {
  db: Db;
  /** The addresses from Settings. Empty: no email is sent. */
  approverEmails: string[];
  /** The staging guard: may this site write to this address? */
  recipientAllowed(email: string): boolean | Promise<boolean>;
  sendEmail(mail: ApprovalMail): Promise<{ ok: boolean }>;
  /** One push to the desk's phones. */
  push(note: { kind: "new" | "reminder"; count: number; minutes: number }): Promise<unknown>;
  /** The site's own address, for the link in the email. */
  siteUrl: string;
};

/**
 * The email to an approver. It carries the count, the wait and the reasons as fixed phrases,
 * and a link to the list. No name, contact detail or text of an enquiry is in it.
 */
export function approvalMail(a: {
  to: string;
  kind: "new" | "reminder";
  count: number;
  minutes: number;
  reasons: readonly ImportantReason[];
  siteUrl: string;
}): ApprovalMail {
  const n = Math.max(1, Math.floor(a.count));
  const link = `${a.siteUrl.replace(/\/$/, "")}${APPROVALS_PATH}`;
  const subject =
    a.kind === "new"
      ? "A reply needs your approval"
      : n === 1
        ? `A reply has waited ${a.minutes} minutes for approval`
        : `${n} replies have waited ${a.minutes} minutes or more for approval`;
  const why = reasonWords(a.reasons);
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1a1a2e">
<p>${subject}.</p>
${why.length > 0 ? `<p>Why it was flagged:</p><ul>${why.map((w) => `<li>${w}</li>`).join("")}</ul>` : ""}
<p>Nothing is sent to the person until an owner or a staff member approves it.</p>
<p><a href="${link}">Open the Needs approval list</a></p>
</div>`;
  return { to: a.to, subject, html };
}

async function tell(
  deps: AlertDeps,
  a: { kind: "new" | "reminder"; count: number; minutes: number; reasons: readonly ImportantReason[] },
): Promise<{ emails: number; blocked: number }> {
  let emails = 0;
  let blocked = 0;
  try {
    await deps.push({ kind: a.kind, count: a.count, minutes: a.minutes });
  } catch {
    // the push is a courtesy
  }
  for (const to of deps.approverEmails) {
    try {
      if (!(await deps.recipientAllowed(to))) {
        blocked += 1;
        continue;
      }
      const sent = await deps.sendEmail(approvalMail({ ...a, to, siteUrl: deps.siteUrl }));
      if (sent.ok) emails += 1;
    } catch {
      // one bad address must not stop the others
    }
  }
  return { emails, blocked };
}

/** The first alert for one enquiry that just entered the queue. Sent once (alerted_at). Never throws. */
export async function alertApproversWith(
  deps: AlertDeps,
  leadId: string,
  now: Date = new Date(),
): Promise<{ alerted: boolean; emails: number; blocked: number }> {
  try {
    const claimed = await run(
      deps.db,
      "UPDATE lead_triage SET alerted_at = ? WHERE lead_id = ? AND approval = 'pending' AND alerted_at IS NULL",
      now.toISOString(),
      leadId,
    );
    if (claimed === 0) return { alerted: false, emails: 0, blocked: 0 };
    const row = await first<{ reasons: string }>(
      deps.db,
      "SELECT reasons FROM lead_triage WHERE lead_id = ?",
      leadId,
    );
    const told = await tell(deps, {
      kind: "new",
      count: 1,
      minutes: 0,
      reasons: readReasons(row?.reasons ?? "[]"),
    });
    await auditRow(deps.db, {
      entity: "leads",
      entityId: leadId,
      action: "approval_alert_sent",
      diff: { emails: told.emails, blocked: told.blocked },
    });
    return { alerted: true, ...told };
  } catch {
    console.warn("[lead-replies] approval alert failed");
    return { alerted: false, emails: 0, blocked: 0 };
  }
}

/**
 * The reminders, run by the 15 minute cron. Each waiting enquiry is reminded once after the
 * 15 minute mark and once after the 60 minute mark; one message covers all that crossed a mark
 * in this run. Never throws.
 */
export async function remindApproversWith(
  deps: AlertDeps,
  now: Date = new Date(),
): Promise<{ reminded15: number; reminded60: number }> {
  const out = { reminded15: 0, reminded60: 0 };
  try {
    for (const mark of [SLA_WARN_MINUTES, SLA_TARGET_MINUTES] as const) {
      const column = mark === SLA_TARGET_MINUTES ? "reminded_15_at" : "reminded_60_at";
      const before = new Date(now.getTime() - mark * 60_000).toISOString();
      const due = await rows<{ lead_id: string }>(
        deps.db,
        `SELECT t.lead_id FROM lead_triage t JOIN leads l ON l.id = t.lead_id
         WHERE t.approval = 'pending' AND t.${column} IS NULL AND t.created_at <= ?
           AND l.status <> 'spam' AND l.merged_into IS NULL
         ORDER BY t.created_at ASC LIMIT 50`,
        before,
      );
      if (due.length === 0) continue;
      let claimed = 0;
      for (const d of due) {
        claimed += await run(
          deps.db,
          `UPDATE lead_triage SET ${column} = ? WHERE lead_id = ? AND approval = 'pending' AND ${column} IS NULL`,
          now.toISOString(),
          d.lead_id,
        );
        // An enquiry first seen past 60 minutes gets the 60 minute reminder only.
        if (mark === SLA_WARN_MINUTES) {
          await run(
            deps.db,
            "UPDATE lead_triage SET reminded_15_at = ? WHERE lead_id = ? AND reminded_15_at IS NULL",
            now.toISOString(),
            d.lead_id,
          );
        }
      }
      if (claimed === 0) continue;
      await tell(deps, { kind: "reminder", count: claimed, minutes: mark, reasons: [] });
      if (mark === SLA_TARGET_MINUTES) out.reminded15 = claimed;
      else out.reminded60 = claimed;
    }
  } catch {
    console.warn("[lead-replies] approval reminders failed");
  }
  return out;
}
