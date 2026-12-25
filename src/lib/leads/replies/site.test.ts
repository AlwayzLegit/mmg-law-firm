import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import { addLead, count, repliesTestDb } from "@/test/replies-db";

// The real wiring over the real schema. Only the outside world is a stand-in: the Worker's
// vars, the site address, the mail provider and the phone alert.
const mocks = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  site: { url: "https://staging.mmg-lawfirm.com" },
  sendEmail: vi.fn(),
  notifyDesk: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: async () => ({ env: mocks.env }) }));
vi.mock("@/lib/seo/canonical", () => ({ siteUrl: () => mocks.site.url }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("@/lib/push/site", () => ({ notifyDesk: mocks.notifyDesk }));

import { FIRM } from "@/lib/constants";

import { saveApprovers } from "./reply-settings";
import { approvalBlock, clientMailHeaders, navBadges, onNewLead, receiveMail, replySettingsView, runApprovalReminders } from "./site";

const ALL_ON = {
  LEAD_INSTANT_NOTE_SINCE: "2026-01-01T00:00:00Z",
  LEAD_SORTING: "rules",
  LEAD_APPROVAL_QUEUE: "on",
  LEAD_INBOX: "on",
  LEAD_CLIENT_SENDER: "on",
  LEAD_INBOX_SECRET: "k".repeat(40),
};
const input = (description: string) => ({ fullName: "Pat Example", email: "pat@gmail.com", description, locale: "en" });

let sqlite: DatabaseSync;
beforeEach(() => {
  vi.clearAllMocks();
  const made = repliesTestDb();
  sqlite = made.sqlite;
  mocks.env = { DB: made.db };
  mocks.site.url = "https://staging.mmg-lawfirm.com";
  mocks.sendEmail.mockResolvedValue({ ok: true, id: "em_1" });
  mocks.notifyDesk.mockResolvedValue(null);
});

describe("every switch off (production today)", () => {
  it("a new enquiry is not sorted, gets no note, and nothing is written", async () => {
    mocks.site.url = "https://www.mmg-lawfirm.com";
    const id = addLead(sqlite, { email: "real.person@gmail.com", createdAt: new Date() });
    expect(await onNewLead(id, input("My father died in the crash."))).toEqual({ sort: null, note: null });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.notifyDesk).not.toHaveBeenCalled();
    for (const table of ["lead_triage", "lead_auto_notes", "lead_messages", "audit_log", "lead_reply_keys"]) {
      expect(count(sqlite, `SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
    }
  });

  it("the admin looks and behaves as before", async () => {
    const id = addLead(sqlite);
    expect(await navBadges()).toEqual({});
    expect(await replySettingsView()).toBeNull();
    expect(await approvalBlock(id, "intake")).toBeNull();
    expect(await runApprovalReminders()).toBeNull();
    expect(await clientMailHeaders(id)).toEqual({ replyTo: FIRM.intakeEmail });
    expect(await receiveMail({ to: "a@b.c", from: "d@e.f" })).toEqual({ outcome: "off" });
  });
});

describe("every switch on, on staging", () => {
  beforeEach(() => {
    mocks.env = { ...mocks.env, ...ALL_ON, LEAD_TEST_RECIPIENTS: "delivered@resend.dev" };
  });

  it("a real enquirer's address gets no note; the enquiry is still sorted and queued", async () => {
    const id = addLead(sqlite, { email: "real.person@gmail.com", createdAt: new Date() });
    const out = await onNewLead(id, input("My father died in the crash."));
    expect(out.sort).toMatchObject({ class: "important", reasons: ["death"] });
    expect(out.note).toEqual({ sent: false, skipped: "staging-recipient-not-allowed" });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(await navBadges()).toEqual({ approvals: 1, inbox: 0 });
    expect(mocks.notifyDesk).toHaveBeenCalledTimes(1);
    expect(mocks.notifyDesk.mock.calls[0][0]).toMatchObject({ kind: "lead_approval", path: "/admin/leads/approvals" });
    expect(await approvalBlock(id, "intake")).toMatch(/Only an owner or a staff member/);
    expect(await approvalBlock(id, "staff")).toBeNull();
  });

  it("the test address gets the note, from the client-facing sender, with its own signed Reply-To", async () => {
    const id = addLead(sqlite, { email: "delivered@resend.dev", createdAt: new Date() });
    const out = await onNewLead(id, input("Rear ended yesterday."));
    expect(out).toMatchObject({ sort: { class: "simple" }, note: { sent: true } });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const mail = mocks.sendEmail.mock.calls[0][0];
    expect(mail.to).toBe("delivered@resend.dev");
    expect(mail.from).toBe(`"${FIRM.legalName}" <${FIRM.intakeEmail}>`);
    expect(mail.replyTo).toMatch(/^reply\+[a-z2-7]{32}@inbox-staging\.mmg-lawfirm\.com$/);
    expect(mail.replyTo).not.toContain(id);
  });

  it("an enquiry sorted as spam gets no note and no approver alert", async () => {
    const id = addLead(sqlite, { email: "delivered@resend.dev", createdAt: new Date() });
    const out = await onNewLead(id, { ...input("this is a test"), fullName: "test" });
    expect(out).toMatchObject({ sort: { class: "spam" }, note: { sent: false, skipped: "spam" } });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.notifyDesk).not.toHaveBeenCalled();
  });

  it("an approver on the list who is not a test address gets no email from staging", async () => {
    await saveApprovers(mocks.env.DB as never, ["attorney@mmg-lawfirm.com"], "u1");
    const id = addLead(sqlite, { email: null, createdAt: new Date() });
    await onNewLead(id, input("My father died in the crash."));
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("without the signing key the Reply-To stays the intake address", async () => {
    delete mocks.env.LEAD_INBOX_SECRET;
    expect((await clientMailHeaders(addLead(sqlite))).replyTo).toBe(FIRM.intakeEmail);
  });
});

describe("each switch alone", () => {
  it("the instant note alone: no sorting row, the note goes out with the old headers", async () => {
    mocks.site.url = "https://www.mmg-lawfirm.com";
    mocks.env = { ...mocks.env, LEAD_INSTANT_NOTE_SINCE: "2026-01-01T00:00:00Z" };
    const id = addLead(sqlite, { email: "pat@gmail.com", createdAt: new Date() });
    expect(await onNewLead(id, input("My father died in the crash."))).toEqual({ sort: null, note: { sent: true } });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM lead_triage")).toBe(0);
    expect(mocks.sendEmail.mock.calls[0][0]).toMatchObject({ to: "pat@gmail.com", replyTo: FIRM.intakeEmail, from: undefined });
    expect(await navBadges()).toEqual({});
  });

  it("sorting alone: stored, but no queue, no alert, no note", async () => {
    mocks.env = { ...mocks.env, LEAD_SORTING: "rules" };
    const id = addLead(sqlite, { createdAt: new Date() });
    const out = await onNewLead(id, input("My father died in the crash."));
    expect(out).toMatchObject({ sort: { class: "important" }, note: null });
    expect(await approvalBlock(id, "intake")).toBeNull();
    expect(mocks.notifyDesk).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});
