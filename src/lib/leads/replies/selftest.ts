/**
 * The staging selftest of the automatic lead replies (docs/lead-replies.md). It runs the real
 * code against the real database with made-up enquiries, checks each rule, and deletes what it
 * made. No real person is in it and nothing leaves the site except, when a mail key is set, one
 * confirmation to the first test address (Resend's test inbox on staging).
 *
 * It refuses to run on the production host. Every check answers true or false; the run is ok
 * only when all are true. No address, name or message text is in the answer.
 *
 * Pure logic with injected dependencies, so the same run is a unit test on the real schema
 * (selftest.test.ts) and the route on staging (/api/cron/lead-replies-selftest).
 */
import type { DraftBucket } from "@/lib/leads/drafts";

import { decideApprovalWith } from "./approval-decision";
import { NOT_APPROVER, listPending } from "./approvals";
import {
  clientRecipientAllowed,
  inboxDomainFor,
  isProductionSite,
  testRecipients,
  type FlagEnv,
} from "./flags";
import { receiveMailWith, type InboundMail } from "./inbound";
import { sendInstantNoteWith, type NoteDeps } from "./instant-note";
import { checkReplyAddress, replyAddressForLead } from "./reply-address";
import { clientFromHeader, firmMailDomain, readReplySettings } from "./reply-settings";
import { sortLeadWith } from "./sorting";
import { first, rows, run, type Db } from "./store";
import { LEAD_REPLY_TABLES } from "./tables";

export type SelftestDeps = {
  db: Db;
  env: FlagEnv;
  siteUrl: string;
  /** The inbox signing key, or null: then a throwaway key made for this run is used. */
  secret: string | null;
  /** The real mail sender. Called at most once, for the first test address. */
  sendEmail: NoteDeps["send"];
};

export type SelftestResult =
  | { ok: boolean; checks: Record<string, boolean>; cleaned: boolean; realKey: boolean }
  | { ok: false; reason: string };

const REAL_LOOKING = "not-a-test-address@example.com";
const PASS = "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass";

async function makeLead(
  db: Db,
  a: { email: string | null; description: string; createdAt: Date },
): Promise<string> {
  const id = crypto.randomUUID();
  await run(
    db,
    `INSERT INTO leads (id, full_name, email, phone, description, status, tags, created_at)
     VALUES (?, 'Selftest Lead Replies', ?, '+15555550100', ?, 'new', '["selftest"]', ?)`,
    id,
    a.email,
    a.description,
    a.createdAt.toISOString(),
  );
  return id;
}

export async function runRepliesSelftest(
  deps: SelftestDeps,
  now: Date = new Date(),
): Promise<SelftestResult> {
  const { db, env } = deps;
  if (isProductionSite(deps.siteUrl)) return { ok: false, reason: "refused on production" };

  const have = await rows<{ name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${LEAD_REPLY_TABLES.map(() => "?").join(", ")})`,
    ...LEAD_REPLY_TABLES,
  ).catch(() => []);
  if (have.length !== LEAD_REPLY_TABLES.length) {
    return { ok: false, reason: "migration 0003 not applied" };
  }
  const testEmail = testRecipients(env).emails[0];
  if (!testEmail) return { ok: false, reason: "no test address in LEAD_TEST_RECIPIENTS" };

  const checks: Record<string, boolean> = {};
  const leadIds: string[] = [];
  const tag = `selftest-${crypto.randomUUID().slice(0, 8)}`;
  const guard = (email: string) => clientRecipientAllowed(env, deps.siteUrl, { email }).allowed;
  let cleaned = false;

  try {
    // 1. The staging guard.
    checks.guardBlocksOthers = !guard(REAL_LOOKING) && !guard(`x${testEmail}`);
    checks.guardAllowsTestAddress = guard(testEmail);

    const since = new Date(now.getTime() - 60_000);
    let calls = 0;
    const counting: NoteDeps["send"] = async () => {
      calls += 1;
      return { ok: true, id: `${tag}-note` };
    };
    const note = (send: NoteDeps["send"]): NoteDeps => ({
      db,
      since,
      recipientAllowed: guard,
      send,
      replyTo: async () => "intake@example.invalid",
    });

    // 2. A real-looking address on staging: nothing leaves.
    const other = await makeLead(db, { email: REAL_LOOKING, description: "selftest", createdAt: now });
    leadIds.push(other);
    const blocked = await sendInstantNoteWith(note(counting), other, now);
    checks.noteBlockedOffTheList =
      !blocked.sent && "skipped" in blocked && blocked.skipped === "staging-recipient-not-allowed" && calls === 0;

    // 3. Sorting: an enquiry that names a deadline is important and waits for approval.
    const flagged = await makeLead(db, {
      email: testEmail,
      description: "I was rear ended last month and the insurance letter says I have a deadline to answer.",
      createdAt: now,
    });
    leadIds.push(flagged);
    const sorted = await sortLeadWith(
      { db, binding: null, mode: "rules", approvalQueue: true },
      flagged,
      {
        fullName: "Selftest Lead Replies",
        email: testEmail,
        description: "I was rear ended last month and the insurance letter says I have a deadline to answer.",
        practiceArea: "car-accidents",
        locale: "en",
      },
      now,
    );
    checks.sortedImportantWithReason =
      sorted?.class === "important" && sorted.reasons.includes("deadline");
    checks.queueListsIt = (await listPending(db, 200)).some((p) => p.leadId === flagged);

    // 4. The instant note: sent once, logged, and not again inside 24 hours.
    const sent = await sendInstantNoteWith(note(deps.sendEmail), flagged, now);
    checks.noteSentToTestAddress = sent.sent === true;
    const logged = await first<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM lead_messages WHERE lead_id = ? AND direction = 'outbound' AND author_id IS NULL AND status = 'sent'",
      flagged,
    );
    const audited = await first<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'instant_note_sent'",
      flagged,
    );
    checks.noteLoggedAndAudited = Number(logged?.n) === 1 && Number(audited?.n) === 1;

    const again = await makeLead(db, { email: testEmail, description: "selftest again", createdAt: now });
    leadIds.push(again);
    calls = 0;
    const second = await sendInstantNoteWith(note(counting), again, new Date(now.getTime() + 60_000));
    checks.oneNotePerAddressPer24h =
      !second.sent && "skipped" in second && second.skipped === "recent-note" && calls === 0;

    // 5. An enquiry from before the switch-on time gets none.
    const old = await makeLead(db, {
      email: testEmail,
      description: "selftest old",
      createdAt: new Date(since.getTime() - 3_600_000),
    });
    leadIds.push(old);
    const before = await sendInstantNoteWith(note(counting), old, new Date(now.getTime() + 2 * 86_400_000));
    checks.noNoteBeforeSwitchOn =
      !before.sent && "skipped" in before && before.skipped === "before-switch-on" && calls === 0;

    // 6. Spam by sorting: status spam, audited, no note.
    const junk = await makeLead(db, { email: testEmail, description: "test test", createdAt: now });
    leadIds.push(junk);
    const junkSort = await sortLeadWith(
      { db, binding: null, mode: "rules", approvalQueue: true },
      junk,
      { fullName: "test", email: testEmail, description: "test test", locale: "en" },
      now,
    );
    const junkRow = await first<{ status: string }>(db, "SELECT status FROM leads WHERE id = ?", junk);
    const junkNote = await sendInstantNoteWith(note(counting), junk, new Date(now.getTime() + 2 * 86_400_000));
    checks.spamSortedNoNote =
      junkSort?.class === "spam" &&
      junkRow?.status === "spam" &&
      !junkNote.sent &&
      "skipped" in junkNote &&
      junkNote.skipped === "spam" &&
      calls === 0;

    // 7. The approval queue: an intake account is refused; a drop by staff ends the wait.
    const bucket: DraftBucket = { put: async () => undefined, get: async () => null };
    let sends = 0;
    const draft = {
      bucket,
      send: async () => {
        sends += 1;
        return { ok: true as const };
      },
      audit: () => undefined,
    };
    const refused = await decideApprovalWith(
      { db, draft },
      { leadId: flagged, userId: "selftest", role: "intake", action: "edit", body: "selftest" },
    );
    const dropped = await decideApprovalWith(
      { db, draft },
      { leadId: flagged, userId: "selftest", role: "staff", action: "drop" },
    );
    checks.onlyOwnerAndStaffApprove =
      !refused.ok && refused.error === NOT_APPROVER && dropped.ok && sends === 0;
    checks.queueEmptiedByDrop = !(await listPending(db, 200)).some((p) => p.leadId === flagged);

    // 8. The inbox, with simulated messages.
    const secret = deps.secret ?? `${crypto.randomUUID()}${crypto.randomUUID()}`;
    const domain = inboxDomainFor(deps.siteUrl);
    const address = await replyAddressForLead(db, secret, flagged, domain);
    const verified = await checkReplyAddress(secret, address, domain);
    checks.replyAddressSignedNoLeadId = verified.ok && !address.includes(flagged);

    let alerts = 0;
    const inbox = { db, secret, domain, notify: async () => void (alerts += 1) };
    const mail = (over: Partial<InboundMail>): InboundMail => ({
      to: address,
      from: testEmail,
      subject: "Re: selftest",
      text: "Thank you, here is my answer.\n\nOn Mon, Jan 5, 2026 at 9:00 AM MMG Law Firm wrote:\n> the earlier message",
      messageId: `<${tag}-1@example.invalid>`,
      authResults: PASS,
      ...over,
    });
    const threaded = await receiveMailWith(inbox, mail({}), now);
    const stored = await first<{ body: string }>(
      db,
      "SELECT body FROM lead_messages WHERE lead_id = ? AND direction = 'inbound'",
      flagged,
    );
    const unread = await first<{ unread: number }>(
      db,
      "SELECT unread FROM lead_inbox_state WHERE lead_id = ?",
      flagged,
    );
    checks.replyOnThreadUnreadAlert =
      threaded.outcome === "thread" && Number(unread?.unread) === 1 && alerts === 1;
    checks.quotedTextStripped = stored?.body === "Thank you, here is my answer.";
    checks.sameMessageOnce = (await receiveMailWith(inbox, mail({}), now)).outcome === "duplicate";

    const held = async (over: Partial<InboundMail>, reason: string) => {
      const r = await receiveMailWith(inbox, mail(over), now);
      return r.outcome === "held" && r.reason === reason;
    };
    checks.otherSenderHeld = await held(
      { from: REAL_LOOKING, messageId: `<${tag}-2@example.invalid>` },
      "sender-mismatch",
    );
    checks.spoofedSenderHeld = await held(
      {
        authResults: "mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail",
        messageId: `<${tag}-3@example.invalid>`,
      },
      "sender-unverified",
    );
    checks.forgedAddressHeld = await held(
      {
        to: address.replace(/.@/, (m) => (m[0] === "a" ? "b@" : "a@")),
        messageId: `<${tag}-4@example.invalid>`,
      },
      "bad-signature",
    );
    const onThread = await first<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM lead_messages WHERE lead_id = ? AND direction = 'inbound'",
      flagged,
    );
    checks.heldNeverOnEnquiry = Number(onThread?.n) === 1 && alerts === 1;

    // 9. The client-facing sender is on the firm's own mail domain.
    checks.senderOnFirmDomain = clientFromHeader(await readReplySettings(db)).endsWith(
      `@${firmMailDomain()}>`,
    );
  } catch {
    checks.ranToTheEnd = false;
  } finally {
    try {
      await run(db, "DELETE FROM lead_mail_held WHERE message_id LIKE ?", `${tag}-%`);
      for (const id of leadIds) {
        for (const table of ["lead_messages", "lead_triage", "lead_auto_notes", "lead_reply_keys", "lead_inbox_state"]) {
          await run(db, `DELETE FROM ${table} WHERE lead_id = ?`, id);
        }
        await run(db, "DELETE FROM leads WHERE id = ?", id);
      }
      const left = await first<{ n: number }>(
        db,
        `SELECT COUNT(*) AS n FROM leads WHERE id IN (${leadIds.map(() => "?").join(", ") || "NULL"})`,
        ...leadIds,
      );
      cleaned = Number(left?.n ?? 0) === 0;
    } catch {
      cleaned = false;
    }
  }

  const ok = cleaned && Object.values(checks).every(Boolean);
  return { ok, checks, cleaned, realKey: deps.secret !== null };
}
