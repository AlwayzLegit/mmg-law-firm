/**
 * Automatic lead replies: the real wiring. Every function here reads the switches first and does
 * nothing (no database read, no send) when its own switch is off, so a deploy with the flags off
 * behaves exactly as before. None of them throws.
 */
import "server-only";

import { FIRM } from "@/lib/constants";
import { sendEmail } from "@/lib/email/resend";
import { notifyDesk } from "@/lib/push/site";
import { siteUrl } from "@/lib/seo/canonical";

import {
  APPROVALS_PATH,
  NOT_APPROVER,
  alertApproversWith,
  canApprove,
  closeApproval,
  isPending,
  pendingCount,
  remindApproversWith,
  type AlertDeps,
} from "./approvals";
import { clientRecipientAllowed, inboxDomainFor } from "./flags";
import {
  markRead,
  receiveMailWith,
  unreadTotals,
  type InboundMail,
  type InboundOutcome,
} from "./inbound";
import { sendInstantNoteWith, type NoteResult } from "./instant-note";
import { replyAddressForLead } from "./reply-address";
import {
  DEFAULT_CLIENT_FROM,
  clientFromHeader,
  firmMailDomain,
  readReplySettings,
} from "./reply-settings";
import { scrubReplyDataWith, type ScrubResult } from "./privacy";
import { flagEnv, inboxSecret, repliesDb, replyFlags, sortingBinding } from "./runtime";
import { readSort, sortLeadWith, type SortResult } from "./sorting";
import type { SortInput } from "./sorting-rules";
import type { Db } from "./store";

/**
 * The From and Reply-To of one client-facing email.
 *   from     set only while LEAD_CLIENT_SENDER is on (else the mail keeps RESEND_FROM_EMAIL)
 *   replyTo  the enquiry's own inbox address while LEAD_INBOX is on and the Worker holds the
 *            signing key; otherwise the intake address, as before
 */
export async function clientMailHeaders(
  leadId: string,
): Promise<{ from?: string; replyTo: string }> {
  const out: { from?: string; replyTo: string } = { replyTo: FIRM.intakeEmail };
  try {
    const flags = await replyFlags();
    if (!flags.clientSender && !flags.inbox) return out;
    const db = await repliesDb();
    if (flags.clientSender) out.from = clientFromHeader(await readReplySettings(db));
    if (flags.inbox && db) {
      const secret = await inboxSecret();
      if (secret) {
        out.replyTo = await replyAddressForLead(db, secret, leadId, inboxDomainFor(siteUrl()));
      }
    }
  } catch {
    console.warn("[lead-replies] client mail headers fell back to the defaults");
  }
  return out;
}

async function alertDeps(db: Db): Promise<AlertDeps> {
  const env = await flagEnv();
  const site = siteUrl();
  const settings = await readReplySettings(db);
  return {
    db,
    approverEmails: settings.approverEmails,
    recipientAllowed: (email) => clientRecipientAllowed(env, site, { email }).allowed,
    sendEmail: (mail) => sendEmail(mail),
    push: (n) =>
      notifyDesk({
        kind: "lead_approval",
        entity: "leads",
        entityId: null,
        title:
          n.kind === "new"
            ? "A reply needs approval"
            : n.count === 1
              ? "A reply is waiting for approval"
              : `${n.count} replies are waiting for approval`,
        body:
          n.kind === "new"
            ? "Open the list to approve, edit or drop it."
            : `Waiting ${n.minutes} min or more.`,
        path: APPROVALS_PATH,
        tag: "lead-approval",
        ttlSeconds: 4 * 3600,
      }),
    siteUrl: site,
  };
}

export type NewLeadOutcome = {
  sort: SortResult | null;
  note: NoteResult | null;
};

/**
 * Runs after a new, stored enquiry that the form's own spam check let through: sorting first
 * (so an enquiry it calls spam gets no note), the approver alert when it was flagged, then the
 * instant note. Called inside runAfterResponse, so the visitor never waits on it.
 */
export async function onNewLead(leadId: string, input: SortInput): Promise<NewLeadOutcome> {
  const out: NewLeadOutcome = { sort: null, note: null };
  try {
    const flags = await replyFlags();
    if (flags.sorting === "off" && !flags.instantNoteSince) return out;
    const db = await repliesDb();
    if (!db) return out;

    if (flags.sorting !== "off") {
      out.sort = await sortLeadWith(
        {
          db,
          binding: flags.sorting === "on" ? await sortingBinding() : null,
          mode: flags.sorting,
          approvalQueue: flags.approvalQueue,
        },
        leadId,
        input,
      );
      if (out.sort?.class === "important" && flags.approvalQueue) {
        await alertApproversWith(await alertDeps(db), leadId);
      }
    }

    if (flags.instantNoteSince) {
      const env = await flagEnv();
      const site = siteUrl();
      const headers = await clientMailHeaders(leadId);
      out.note = await sendInstantNoteWith(
        {
          db,
          since: flags.instantNoteSince,
          recipientAllowed: (email) => clientRecipientAllowed(env, site, { email }).allowed,
          send: (mail) => sendEmail({ ...mail, from: headers.from }),
          replyTo: async () => headers.replyTo,
        },
        leadId,
      );
    }
  } catch {
    console.warn("[lead-replies] new enquiry step failed");
  }
  return out;
}

/** The approval reminders, from the 15 minute cron. Nothing when the queue is off. */
export async function runApprovalReminders(): Promise<{ reminded15: number; reminded60: number } | null> {
  try {
    const flags = await replyFlags();
    if (!flags.approvalQueue) return null;
    const db = await repliesDb();
    if (!db) return null;
    return await remindApproversWith(await alertDeps(db));
  } catch {
    return null;
  }
}

/**
 * The reason this admin may not send or drop a reply for this enquiry, or null when they may.
 * Only bites while the queue is on and the enquiry waits for approval.
 */
export async function approvalBlock(leadId: string, role: string): Promise<string | null> {
  try {
    const flags = await replyFlags();
    if (!flags.approvalQueue) return null;
    const db = await repliesDb();
    if (!db) return null;
    if (!(await isPending(db, leadId))) return null;
    return canApprove(role) ? null : NOT_APPROVER;
  } catch {
    // The check could not run. Refuse a role that could never approve, let the others through.
    return canApprove(role) ? null : NOT_APPROVER;
  }
}

/** Ends an enquiry's wait after a reply went out or was dropped. Quiet when it was not waiting. */
export async function settleApproval(
  leadId: string,
  outcome: "sent" | "dropped",
  userId: string,
): Promise<void> {
  try {
    const flags = await replyFlags();
    if (!flags.approvalQueue) return;
    const db = await repliesDb();
    if (db) await closeApproval(db, { leadId, outcome, userId });
  } catch {
    // the reply itself already went out or was dropped
  }
}

/**
 * "Delete personal data", for the lead reply tables (privacy.ts). Not behind a switch: rows
 * written while a feature was on must go even after it was turned off. Call it before the
 * enquiry itself is blanked. A site with no D1 binding holds none of these tables.
 */
export async function scrubLeadReplyData(leadId: string, userId: string): Promise<ScrubResult> {
  let db: Db | null;
  try {
    db = await repliesDb();
  } catch {
    return { ok: false, error: "The held mail and sorting data could not be deleted." };
  }
  if (!db) return { ok: true, held: 0, state: "no-tables" };
  return scrubReplyDataWith(db, leadId, userId);
}

/** One parsed inbound message from the mail Worker. Refused while the inbox is off. */
export async function receiveMail(
  mail: InboundMail,
): Promise<InboundOutcome | { outcome: "off" }> {
  const flags = await replyFlags();
  if (!flags.inbox) return { outcome: "off" };
  const db = await repliesDb();
  if (!db) return { outcome: "error" };
  return receiveMailWith(
    {
      db,
      secret: await inboxSecret(),
      domain: inboxDomainFor(siteUrl()),
      notify: (leadId) =>
        notifyDesk({
          kind: "lead_reply",
          entity: "leads",
          entityId: leadId,
          title: "New email reply from a lead",
          body: "Open the lead to read it and reply.",
          path: `/admin/leads/${leadId}`,
          tag: `lead-reply-${leadId}`,
          ttlSeconds: 12 * 3600,
        }),
    },
    mail,
  );
}

/** Opening an enquiry reads its replies. Nothing when the inbox is off. */
export async function markLeadRead(leadId: string, userId: string): Promise<void> {
  try {
    const flags = await replyFlags();
    if (!flags.inbox) return;
    const db = await repliesDb();
    if (db) await markRead(db, leadId, userId);
  } catch {
    // reading the page must not fail on this
  }
}

/**
 * The counts beside the two nav entries. A key is present only while its feature is on, and
 * the nav shows an entry only when its key is present, so a site with the flags off looks as
 * it always did.
 */
export async function navBadges(): Promise<{ approvals?: number; inbox?: number }> {
  const out: { approvals?: number; inbox?: number } = {};
  try {
    const flags = await replyFlags();
    if (!flags.approvalQueue && !flags.inbox) return out;
    const db = await repliesDb();
    if (flags.approvalQueue) out.approvals = db ? await pendingCount(db) : 0;
    if (flags.inbox) {
      const totals = db ? await unreadTotals(db) : { unread: 0, held: 0 };
      out.inbox = totals.unread + totals.held;
    }
  } catch {
    // the nav must render whatever happens here
  }
  return out;
}

/** How sorting filed one enquiry, for its page. Null while sorting is off or it was not sorted. */
export async function leadSortView(
  leadId: string,
): Promise<{ sort: SortResult; pending: boolean } | null> {
  try {
    const flags = await replyFlags();
    if (flags.sorting === "off") return null;
    const db = await repliesDb();
    if (!db) return null;
    const sort = await readSort(db, leadId);
    if (!sort) return null;
    return { sort, pending: flags.approvalQueue && (await isPending(db, leadId)) };
  } catch {
    return null;
  }
}

/** What the Settings card shows. Null while neither the queue nor the sender setting is on. */
export async function replySettingsView(): Promise<{
  approvalQueueOn: boolean;
  clientSenderOn: boolean;
  approverEmails: string[];
  fromName: string;
  fromEmail: string;
  defaultFrom: string;
  mailDomain: string;
} | null> {
  try {
    const flags = await replyFlags();
    if (!flags.approvalQueue && !flags.clientSender) return null;
    const settings = await readReplySettings(await repliesDb());
    return {
      approvalQueueOn: flags.approvalQueue,
      clientSenderOn: flags.clientSender,
      approverEmails: settings.approverEmails,
      fromName: settings.clientFromName ?? "",
      fromEmail: settings.clientFromEmail ?? "",
      defaultFrom: `${DEFAULT_CLIENT_FROM.name} <${DEFAULT_CLIENT_FROM.email}>`,
      mailDomain: firmMailDomain(),
    };
  } catch {
    return null;
  }
}
