import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import { DISCLAIMERS, FIRM } from "@/lib/constants";
import type { D1Like } from "@/lib/db/d1Client";
import { addLead, count, repliesTestDb } from "@/test/replies-db";

import { clientRecipientAllowed } from "./flags";
import { INSTANT_NOTE_BODY, INSTANT_NOTE_SUBJECT, instantNoteHtml, sendInstantNoteWith, type NoteDeps } from "./instant-note";

const SINCE = new Date("2026-12-26T00:00:00Z");
const NOW = new Date("2026-12-27T12:00:00Z");
const HOURS = 3_600_000;

describe("the instant note's fixed text", () => {
  it("says it was received, that someone will be in touch, and gives the firm phone", () => {
    expect(INSTANT_NOTE_BODY).toContain("We received your message");
    expect(INSTANT_NOTE_BODY).toContain("someone from the firm will be in touch");
    expect(INSTANT_NOTE_BODY).toContain(FIRM.phone);
  });
  it("says contacting the firm does not create an attorney-client relationship, and is not advice", () => {
    expect(INSTANT_NOTE_BODY).toContain("does not create an attorney-client relationship");
    expect(INSTANT_NOTE_BODY).toContain("It is not legal advice");
  });
  it("states no deadline, promises no representation and gives no advice", () => {
    const text = `${INSTANT_NOTE_SUBJECT}\n${INSTANT_NOTE_BODY}`.toLowerCase();
    for (const word of ["within", "hours", "minutes", "today", "tomorrow", "business day", "deadline", "statute", "we will represent", "your case", "your claim", "you should", "you may be entitled", "compensation", "free consultation", "guarantee", "soon", "shortly", "asap"]) {
      expect(text, word).not.toContain(word);
    }
    expect(text).not.toMatch(/\d+\s*(hour|day|minute)/);
  });
  it("keeps the advertising and general disclaimer footer", () => {
    const html = instantNoteHtml();
    expect(html).toContain(DISCLAIMERS.advertising);
    expect(html).toContain(DISCLAIMERS.general);
  });
  it("has no em dash", () => {
    expect(`${INSTANT_NOTE_SUBJECT}${instantNoteHtml()}`).not.toContain("\u2014");
  });
});

describe("sending the instant note", () => {
  let sqlite: DatabaseSync;
  let db: D1Like;
  let send: ReturnType<typeof vi.fn<NoteDeps["send"]>>;
  beforeEach(() => {
    ({ sqlite, db } = repliesTestDb());
    send = vi.fn<NoteDeps["send"]>(async () => ({ ok: true, id: "em_1" }));
  });
  const deps = (over: Partial<NoteDeps> = {}): NoteDeps => ({
    db,
    since: SINCE,
    recipientAllowed: () => true,
    send,
    replyTo: async () => "intake@mmg-lawfirm.com",
    ...over,
  });

  it("sends one fixed note, logs it to lead_messages and audit_log", async () => {
    const id = addLead(sqlite, { email: "Pat@Example.org", createdAt: NOW });
    expect(await sendInstantNoteWith(deps(), id, NOW)).toEqual({ sent: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual({
      to: "pat@example.org",
      subject: INSTANT_NOTE_SUBJECT,
      html: instantNoteHtml(),
      replyTo: "intake@mmg-lawfirm.com",
    });
    const msg = sqlite.prepare("SELECT * FROM lead_messages WHERE lead_id = ?").get(id) as Record<string, unknown>;
    expect(msg).toMatchObject({ channel: "email", direction: "outbound", author_id: null, body: INSTANT_NOTE_BODY, status: "sent", provider_id: "em_1" });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'instant_note_sent'", id)).toBe(1);
    // The address itself is not kept in the 24 hour table, only its hash.
    const claim = sqlite.prepare("SELECT email_key FROM lead_auto_notes").get() as { email_key: string };
    expect(claim.email_key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("one note per email address per 24 hours, whatever the letter case", async () => {
    const a = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
    const b = addLead(sqlite, { email: "PAT@example.org", createdAt: NOW });
    await sendInstantNoteWith(deps(), a, NOW);
    expect(await sendInstantNoteWith(deps(), b, new Date(NOW.getTime() + 23 * HOURS))).toEqual({ sent: false, skipped: "recent-note" });
    expect(send).toHaveBeenCalledTimes(1);
    const c = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
    expect(await sendInstantNoteWith(deps(), c, new Date(NOW.getTime() + 24 * HOURS + 1000))).toEqual({ sent: true });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("two enquiries from one address at the same moment get one note between them", async () => {
    const a = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
    const b = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
    const results = await Promise.all([sendInstantNoteWith(deps(), a, NOW), sendInstantNoteWith(deps(), b, NOW)]);
    expect(results.filter((r) => r.sent)).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("another address is not held back", async () => {
    const a = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
    const b = addLead(sqlite, { email: "sam@example.org", createdAt: NOW });
    await sendInstantNoteWith(deps(), a, NOW);
    expect(await sendInstantNoteWith(deps(), b, NOW)).toEqual({ sent: true });
  });

  it("never sends to an enquiry created before the switch was turned on", async () => {
    const id = addLead(sqlite, { createdAt: new Date(SINCE.getTime() - 1000) });
    expect(await sendInstantNoteWith(deps(), id, NOW)).toEqual({ sent: false, skipped: "before-switch-on" });
    const edge = addLead(sqlite, { email: "edge@example.org", createdAt: SINCE });
    expect(await sendInstantNoteWith(deps(), edge, NOW)).toEqual({ sent: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("is off without a switch-on time", async () => {
    const id = addLead(sqlite, { createdAt: NOW });
    expect(await sendInstantNoteWith(deps({ since: null }), id, NOW)).toEqual({ sent: false, skipped: "off" });
    expect(send).not.toHaveBeenCalled();
  });

  it("sends nothing to spam, to an enquiry with no email, or to a missing enquiry", async () => {
    const spam = addLead(sqlite, { status: "spam", createdAt: NOW });
    const noEmail = addLead(sqlite, { email: null, createdAt: NOW });
    expect(await sendInstantNoteWith(deps(), spam, NOW)).toEqual({ sent: false, skipped: "spam" });
    expect(await sendInstantNoteWith(deps(), noEmail, NOW)).toEqual({ sent: false, skipped: "no-email" });
    expect(await sendInstantNoteWith(deps(), "nope", NOW)).toEqual({ sent: false, skipped: "no-lead" });
    expect(send).not.toHaveBeenCalled();
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM lead_messages")).toBe(0);
  });

  it("PROOF: on staging a real enquirer's address is never sent to", async () => {
    const env = { LEAD_TEST_RECIPIENTS: "delivered@resend.dev" };
    const guard = (email: string) => clientRecipientAllowed(env, "https://staging.mmg-lawfirm.com", { email }).allowed;
    const real = addLead(sqlite, { email: "real.person@gmail.com", createdAt: NOW });
    expect(await sendInstantNoteWith(deps({ recipientAllowed: guard }), real, NOW)).toEqual({ sent: false, skipped: "staging-recipient-not-allowed" });
    expect(send).not.toHaveBeenCalled();
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM lead_messages")).toBe(0);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'instant_note_skipped'")).toBe(1);
    const test = addLead(sqlite, { email: "delivered@resend.dev", createdAt: NOW });
    expect(await sendInstantNoteWith(deps({ recipientAllowed: guard }), test, NOW)).toEqual({ sent: true });
    expect(send.mock.calls.map((c) => c[0].to)).toEqual(["delivered@resend.dev"]);
  });

  it("a failed send is logged as failed and gives the 24 hour claim back", async () => {
    const id = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
    send.mockResolvedValueOnce({ ok: false, error: "provider said: pat@example.org bounced" });
    expect(await sendInstantNoteWith(deps(), id, NOW)).toEqual({ sent: false, failed: true });
    const msg = sqlite.prepare("SELECT status, error FROM lead_messages WHERE lead_id = ?").get(id) as { status: string; error: string };
    expect(msg.status).toBe("failed");
    expect(msg.error).not.toContain("pat@example.org");
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM lead_auto_notes")).toBe(0);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'instant_note_failed'")).toBe(1);
    const next = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
    expect(await sendInstantNoteWith(deps(), next, NOW)).toEqual({ sent: true });
  });
});
