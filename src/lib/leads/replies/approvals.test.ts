import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import type { D1Like } from "@/lib/db/d1Client";
import { draftKey, storeDraftWith, type DraftBucket } from "@/lib/leads/drafts";
import { addLead, count, repliesTestDb } from "@/test/replies-db";

import { NOT_WAITING, NO_DRAFT_TO_APPROVE, decideApprovalWith } from "./approval-decision";
import {
  NOT_APPROVER,
  alertApproversWith,
  approvalMail,
  canApprove,
  closeApproval,
  isPending,
  listPending,
  pendingCount,
  remindApproversWith,
  type AlertDeps,
} from "./approvals";
import { clientRecipientAllowed } from "./flags";
import { sortLeadWith } from "./sorting";

const T0 = new Date("2026-12-27T12:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const DRAFT = "Hello Pat, thank you for writing to us. When is a good time to talk?";

let sqlite: DatabaseSync;
let db: D1Like;
beforeEach(() => {
  ({ sqlite, db } = repliesTestDb());
});

/** A flagged enquiry, sorted at `when`. */
async function flagged(when: Date = T0, description = "My father died in the crash."): Promise<string> {
  const id = addLead(sqlite, { createdAt: when });
  await sortLeadWith({ db, binding: null, mode: "rules", approvalQueue: true }, id, { fullName: "Pat Example", email: "pat@gmail.com", description, locale: "en" }, when);
  return id;
}

function memoryBucket(): DraftBucket & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    put: async (k: string, v: string) => void store.set(k, v),
    get: async (k: string) => (store.has(k) ? { text: async () => store.get(k) as string } : null),
  };
}

describe("who may approve", () => {
  it("owner and staff only", () => {
    expect(canApprove("owner")).toBe(true);
    expect(canApprove("staff")).toBe(true);
    for (const role of ["intake", "editor", "", null, undefined, "OWNER", "admin"]) expect(canApprove(role)).toBe(false);
  });
});

describe("the Needs approval list", () => {
  it("lists each waiting enquiry with the reasons it was flagged, longest wait first", async () => {
    const late = await flagged(at(5), "I was hit by a city bus and my lawyer dropped me.");
    const early = await flagged(at(0));
    const list = await listPending(db);
    expect(list.map((p) => p.leadId)).toEqual([early, late]);
    expect(list[0]).toMatchObject({ reasons: ["death"], source: "rules", fullName: "Pat Example" });
    expect(list[1].reasons).toEqual(["government"]);
    expect(await pendingCount(db)).toBe(2);
  });

  it("leaves out simple enquiries, spam and merged enquiries", async () => {
    const simple = addLead(sqlite);
    await sortLeadWith({ db, binding: null, mode: "rules", approvalQueue: true }, simple, { fullName: "Pat Example", description: "Rear ended yesterday.", locale: "en" }, T0);
    const spam = await flagged();
    sqlite.prepare("UPDATE leads SET status = 'spam' WHERE id = ?").run(spam);
    const merged = await flagged();
    sqlite.prepare("UPDATE leads SET merged_into = ? WHERE id = ?").run(simple, merged);
    expect(await listPending(db)).toEqual([]);
    expect(await pendingCount(db)).toBe(0);
  });

  it("closing ends the wait once and names who decided", async () => {
    const id = await flagged();
    expect(await closeApproval(db, { leadId: id, outcome: "sent", userId: "u1" }, at(3))).toBe(true);
    expect(await closeApproval(db, { leadId: id, outcome: "dropped", userId: "u2" }, at(4))).toBe(false);
    expect(await isPending(db, id)).toBe(false);
    const row = sqlite.prepare("SELECT approval, approval_by FROM lead_triage WHERE lead_id = ?").get(id);
    expect(row).toMatchObject({ approval: "sent", approval_by: "u1" });
    const audit = sqlite.prepare("SELECT actor_id FROM audit_log WHERE entity_id = ? AND action = 'approval_sent'").get(id);
    expect(audit).toMatchObject({ actor_id: "u1" });
  });
});

describe("Approve and send, Edit, Drop", () => {
  function setup() {
    const bucket = memoryBucket();
    const send = vi.fn<(id: string, body: string) => Promise<{ ok: true } | { ok: false; error?: string }>>(async () => ({ ok: true }));
    const audit = vi.fn();
    return { bucket, send, audit, deps: { db, draft: { bucket, send, audit } } };
  }

  it.each(["approve", "edit", "drop"] as const)("an intake account cannot %s, and nothing is sent", async (action) => {
    const s = setup();
    const id = await flagged();
    await storeDraftWith(s.bucket, id, DRAFT);
    expect(await decideApprovalWith(s.deps, { leadId: id, userId: "u9", role: "intake", action, body: "x" })).toEqual({ ok: false, error: NOT_APPROVER });
    expect(s.send).not.toHaveBeenCalled();
    expect(await isPending(db, id)).toBe(true);
    expect(JSON.parse(s.bucket.store.get(draftKey(id)) as string).usedAt).toBeNull();
  });

  it.each(["owner", "staff"])("Approve and send by %s sends the stored draft once and ends the wait", async (role) => {
    const s = setup();
    const id = await flagged();
    await storeDraftWith(s.bucket, id, DRAFT);
    expect(await decideApprovalWith(s.deps, { leadId: id, userId: "u1", role, action: "approve" })).toEqual({ ok: true });
    expect(s.send).toHaveBeenCalledExactlyOnceWith(id, DRAFT);
    expect(await isPending(db, id)).toBe(false);
    // A second press sends nothing more.
    expect(await decideApprovalWith(s.deps, { leadId: id, userId: "u1", role, action: "approve" })).toEqual({ ok: false, error: NOT_WAITING });
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("Edit sends the approver's text, with or without a stored draft", async () => {
    const s = setup();
    const withDraft = await flagged();
    await storeDraftWith(s.bucket, withDraft, DRAFT);
    expect(await decideApprovalWith(s.deps, { leadId: withDraft, userId: "u1", role: "staff", action: "edit", body: " My own words. " })).toEqual({ ok: true });
    const noDraft = await flagged();
    expect(await decideApprovalWith(s.deps, { leadId: noDraft, userId: "u1", role: "owner", action: "edit", body: "Typed from nothing." })).toEqual({ ok: true });
    expect(s.send.mock.calls).toEqual([[withDraft, "My own words."], [noDraft, "Typed from nothing."]]);
    expect(await pendingCount(db)).toBe(0);
  });

  it("Edit refuses an empty text; Approve refuses when there is no draft", async () => {
    const s = setup();
    const id = await flagged();
    expect((await decideApprovalWith(s.deps, { leadId: id, userId: "u1", role: "owner", action: "edit", body: "  " })).ok).toBe(false);
    expect(await decideApprovalWith(s.deps, { leadId: id, userId: "u1", role: "owner", action: "approve" })).toEqual({ ok: false, error: NO_DRAFT_TO_APPROVE });
    expect(s.send).not.toHaveBeenCalled();
    expect(await isPending(db, id)).toBe(true);
  });

  it("Drop sends nothing, retires the draft and ends the wait", async () => {
    const s = setup();
    const id = await flagged();
    await storeDraftWith(s.bucket, id, DRAFT);
    expect(await decideApprovalWith(s.deps, { leadId: id, userId: "u1", role: "staff", action: "drop" })).toEqual({ ok: true });
    expect(s.send).not.toHaveBeenCalled();
    expect(JSON.parse(s.bucket.store.get(draftKey(id)) as string)).toMatchObject({ outcome: "dropped", usedBy: "u1" });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'approval_dropped'", id)).toBe(1);
  });

  it("a send that fails leaves the enquiry waiting", async () => {
    const s = setup();
    const id = await flagged();
    await storeDraftWith(s.bucket, id, DRAFT);
    s.send.mockResolvedValueOnce({ ok: false, error: "Email failed to send." });
    expect(await decideApprovalWith(s.deps, { leadId: id, userId: "u1", role: "owner", action: "approve" })).toEqual({ ok: false, error: "Email failed to send." });
    expect(await isPending(db, id)).toBe(true);
  });

  it("nothing in sorting or the alerts ever calls the sender: only a press does", async () => {
    const s = setup();
    const id = await flagged();
    await storeDraftWith(s.bucket, id, DRAFT);
    const sendEmail = vi.fn<AlertDeps["sendEmail"]>(async () => ({ ok: true }));
    const alert: AlertDeps = { db, approverEmails: ["boss@mmg-lawfirm.com"], recipientAllowed: () => true, sendEmail, push: async () => undefined, siteUrl: "https://www.mmg-lawfirm.com" };
    await alertApproversWith(alert, id, at(0));
    await remindApproversWith(alert, at(20));
    await remindApproversWith(alert, at(70));
    expect(s.send).not.toHaveBeenCalled();
    expect(JSON.parse(s.bucket.store.get(draftKey(id)) as string).usedAt).toBeNull();
    // The approver mail never went to the enquirer.
    expect(sendEmail.mock.calls.every(([m]) => m.to === "boss@mmg-lawfirm.com")).toBe(true);
  });
});

describe("alerting the approvers", () => {
  let sendEmail: ReturnType<typeof vi.fn<AlertDeps["sendEmail"]>>;
  let push: ReturnType<typeof vi.fn<AlertDeps["push"]>>;
  beforeEach(() => {
    sendEmail = vi.fn<AlertDeps["sendEmail"]>(async () => ({ ok: true }));
    push = vi.fn<AlertDeps["push"]>(async () => undefined);
  });
  const deps = (over: Partial<AlertDeps> = {}): AlertDeps => ({
    db,
    approverEmails: ["boss@mmg-lawfirm.com", "staff@mmg-lawfirm.com"],
    recipientAllowed: () => true,
    sendEmail,
    push,
    siteUrl: "https://www.mmg-lawfirm.com",
    ...over,
  });

  it("the list is empty by default: a push goes out, no email", async () => {
    const id = await flagged();
    expect(await alertApproversWith(deps({ approverEmails: [] }), id, T0)).toEqual({ alerted: true, emails: 0, blocked: 0 });
    expect(push).toHaveBeenCalledExactlyOnceWith({ kind: "new", count: 1, minutes: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("alerts by push and by email to each address on the list, once per enquiry", async () => {
    const id = await flagged();
    expect(await alertApproversWith(deps(), id, T0)).toEqual({ alerted: true, emails: 2, blocked: 0 });
    expect(sendEmail.mock.calls.map(([m]) => m.to)).toEqual(["boss@mmg-lawfirm.com", "staff@mmg-lawfirm.com"]);
    expect(await alertApproversWith(deps(), id, at(1))).toMatchObject({ alerted: false });
    expect(push).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("does not alert for an enquiry that is not waiting", async () => {
    const id = addLead(sqlite);
    expect(await alertApproversWith(deps(), id, T0)).toMatchObject({ alerted: false });
    expect(push).not.toHaveBeenCalled();
  });

  it("the email says why it was flagged and carries nothing about the person", async () => {
    const mail = approvalMail({ to: "boss@mmg-lawfirm.com", kind: "new", count: 1, minutes: 0, reasons: ["death", "minor"], siteUrl: "https://www.mmg-lawfirm.com/" });
    expect(mail.subject).toBe("A reply needs your approval");
    expect(mail.html).toContain("Mentions a death");
    expect(mail.html).toContain("Involves a minor");
    expect(mail.html).toContain('href="https://www.mmg-lawfirm.com/admin/leads/approvals"');
    const id = await flagged();
    await alertApproversWith(deps(), id, T0);
    const sent = sendEmail.mock.calls[0][0];
    for (const secret of ["Pat Example", "delivered@resend.dev", "+12025550123", "father", id]) {
      expect(`${sent.subject}${sent.html}`).not.toContain(secret);
    }
  });

  it("on staging an approver address that is not a test address gets no email", async () => {
    const env = { LEAD_TEST_RECIPIENTS: "delivered@resend.dev" };
    const guard = (email: string) => clientRecipientAllowed(env, "https://staging.mmg-lawfirm.com", { email }).allowed;
    const id = await flagged();
    const r = await alertApproversWith(deps({ approverEmails: ["attorney@mmg-lawfirm.com", "delivered@resend.dev"], recipientAllowed: guard }), id, T0);
    expect(r).toEqual({ alerted: true, emails: 1, blocked: 1 });
    expect(sendEmail.mock.calls.map(([m]) => m.to)).toEqual(["delivered@resend.dev"]);
  });

  it("reminds at the 15 and 60 minute marks, once each", async () => {
    const id = await flagged(T0);
    await alertApproversWith(deps(), id, T0);
    sendEmail.mockClear();
    push.mockClear();

    expect(await remindApproversWith(deps(), at(14))).toEqual({ reminded15: 0, reminded60: 0 });
    expect(push).not.toHaveBeenCalled();

    expect(await remindApproversWith(deps(), at(15))).toEqual({ reminded15: 1, reminded60: 0 });
    expect(push).toHaveBeenLastCalledWith({ kind: "reminder", count: 1, minutes: 15 });
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(sendEmail.mock.calls[0][0].subject).toBe("A reply has waited 15 minutes for approval");

    expect(await remindApproversWith(deps(), at(30))).toEqual({ reminded15: 0, reminded60: 0 });
    expect(await remindApproversWith(deps(), at(60))).toEqual({ reminded15: 0, reminded60: 1 });
    expect(push).toHaveBeenLastCalledWith({ kind: "reminder", count: 1, minutes: 60 });
    expect(await remindApproversWith(deps(), at(200))).toEqual({ reminded15: 0, reminded60: 0 });
    expect(push).toHaveBeenCalledTimes(2);
    expect(sendEmail).toHaveBeenCalledTimes(4);
  });

  it("an enquiry first seen after 60 minutes gets the 60 minute reminder only", async () => {
    await flagged(T0);
    expect(await remindApproversWith(deps(), at(90))).toEqual({ reminded15: 0, reminded60: 1 });
    expect(await remindApproversWith(deps(), at(105))).toEqual({ reminded15: 0, reminded60: 0 });
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("no reminder once it was approved or dropped, and none for spam", async () => {
    const done = await flagged(T0);
    await closeApproval(db, { leadId: done, outcome: "sent", userId: "u1" }, at(2));
    const spam = await flagged(T0);
    sqlite.prepare("UPDATE leads SET status = 'spam' WHERE id = ?").run(spam);
    expect(await remindApproversWith(deps(), at(61))).toEqual({ reminded15: 0, reminded60: 0 });
    expect(push).not.toHaveBeenCalled();
  });

  it("one message covers every enquiry that crossed the mark", async () => {
    await flagged(T0);
    await flagged(at(1));
    expect(await remindApproversWith(deps({ approverEmails: ["boss@mmg-lawfirm.com"] }), at(20))).toEqual({ reminded15: 2, reminded60: 0 });
    expect(push).toHaveBeenCalledExactlyOnceWith({ kind: "reminder", count: 2, minutes: 15 });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
