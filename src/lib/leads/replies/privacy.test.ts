import { beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import type { D1Like } from "@/lib/db/d1Client";
import { DELETED_TEXT } from "@/lib/leads/anonymize";
import { nodeD1 } from "@/test/node-d1";
import { addLead, count, repliesTestDb } from "@/test/replies-db";

import { listPending } from "./approvals";
import { listHeld, listInbox, receiveMailWith, resolveHeld, unreadTotals, type InboundMail } from "./inbound";
import { sendInstantNoteWith } from "./instant-note";
import { scrubReplyDataWith } from "./privacy";
import { replyAddressForLead } from "./reply-address";
import { sortLeadWith } from "./sorting";

const SECRET = "s".repeat(40);
const DOMAIN = "inbox-staging.mmg-lawfirm.com";
const NOW = new Date("2026-12-27T12:00:00Z");
const LATER = new Date("2026-12-28T09:00:00Z");
const PASS = "mx.cloudflare.net; dmarc=pass";
const PERSON = ["pat@example.org", "pat.other@example.net", "old.pat@example.com", "Secret subject", "Private words", "m1@example.org"];

let sqlite: DatabaseSync;
let db: D1Like;
let lead: string;
let dupe: string;
let other: string;
let n = 0;

async function send(leadId: string, over: Partial<InboundMail>) {
  n += 1;
  return receiveMailWith(
    { db, secret: SECRET, domain: DOMAIN, notify: async () => undefined },
    {
      to: await replyAddressForLead(db, SECRET, leadId, DOMAIN),
      from: "pat@example.org",
      subject: "Secret subject",
      text: "Private words about my case.",
      messageId: `<m${n}@example.org>`,
      authResults: PASS,
      ...over,
    },
    NOW,
  );
}
const heldRows = () => sqlite.prepare("SELECT * FROM lead_mail_held ORDER BY received_at, id").all() as Record<string, unknown>[];
const everything = () =>
  JSON.stringify(
    ["lead_mail_held", "lead_triage", "lead_auto_notes", "lead_inbox_state", "audit_log"].map((t) => sqlite.prepare(`SELECT * FROM ${t}`).all()),
  );

beforeEach(async () => {
  ({ sqlite, db } = repliesTestDb());
  n = 0;
  lead = addLead(sqlite, { email: "pat@example.org", createdAt: NOW });
  dupe = addLead(sqlite, { email: "old.pat@example.com", createdAt: NOW });
  sqlite.prepare("UPDATE leads SET merged_into = ? WHERE id = ?").run(lead, dupe);
  other = addLead(sqlite, { email: "sam@example.org", createdAt: NOW });
});

describe("Delete personal data: held mail", () => {
  it("blanks the address, subject, body and message id of every held message of the enquiry, open or resolved", async () => {
    await send(lead, { authResults: null }); // open
    await send(lead, { from: "pat.other@example.net" }); // will be dismissed
    await send(lead, { authResults: null }); // will be attached
    const [a, b] = (await listHeld(db)).filter((h) => h.id !== undefined).slice(0, 2);
    await resolveHeld(db, { id: a.id, action: "dismiss", userId: "staff-1" }, NOW);
    await resolveHeld(db, { id: b.id, action: "attach", userId: "staff-1" }, NOW);
    expect(await listHeld(db)).toHaveLength(1);

    expect(await scrubReplyDataWith(db, lead, "owner-1", LATER)).toEqual({ ok: true, held: 3, state: "done" });

    const rows = heldRows();
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r).toMatchObject({ from_address: "", to_address: "", subject: null, body: DELETED_TEXT, message_id: null });
      expect(r.resolved_at).not.toBeNull();
    }
    // Nothing of theirs is left on the Inbox page.
    expect(await listHeld(db)).toEqual([]);
    expect(await unreadTotals(db)).toEqual({ unread: 0, held: 0 });
    for (const word of PERSON) expect(everything(), word).not.toContain(word);
  });

  it("keeps who resolved a row before, and closes an open one as dismissed by the owner", async () => {
    await send(lead, { authResults: null });
    await send(lead, { from: "pat.other@example.net" });
    const first = (await listHeld(db)).find((h) => h.reason === "sender-mismatch")!;
    await resolveHeld(db, { id: first.id, action: "dismiss", userId: "staff-1" }, NOW);
    await scrubReplyDataWith(db, lead, "owner-1", LATER);
    const rows = heldRows();
    expect(rows.find((r) => r.id === first.id)).toMatchObject({ resolved_by: "staff-1", resolved_at: NOW.toISOString(), resolution: "dismissed" });
    expect(rows.find((r) => r.id !== first.id)).toMatchObject({ resolved_by: "owner-1", resolved_at: LATER.toISOString(), resolution: "dismissed" });
  });

  it("covers the duplicates merged into the enquiry", async () => {
    // Held against the duplicate itself (written before the merge).
    sqlite
      .prepare("INSERT INTO lead_mail_held (message_id, reason, lead_id, from_address, to_address, subject, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("d1@example.com", "sender-unverified", dupe, "old.pat@example.com", "reply+x@inbox", "Secret subject", "Private words");
    expect(await scrubReplyDataWith(db, lead, "owner-1", LATER)).toMatchObject({ ok: true, held: 1 });
    expect(heldRows()[0]).toMatchObject({ from_address: "", body: DELETED_TEXT, subject: null, resolved_by: "owner-1" });
  });

  it("covers held mail that named no enquiry but came from the person's own address", async () => {
    await receiveMailWith(
      { db, secret: SECRET, domain: DOMAIN, notify: async () => undefined },
      { to: `reply+nope@${DOMAIN}`, from: "Pat@Example.org", subject: "Secret subject", text: "Private words", messageId: "<x9@example.org>", authResults: PASS },
      NOW,
    );
    expect(heldRows()[0]).toMatchObject({ lead_id: null, from_address: "pat@example.org" });
    expect(await scrubReplyDataWith(db, lead, "owner-1", LATER)).toMatchObject({ ok: true, held: 1 });
    expect(heldRows()[0]).toMatchObject({ from_address: "", body: DELETED_TEXT });
  });

  it("leaves every other person's held mail alone", async () => {
    await send(other, { from: "sam@example.org", authResults: null, text: "Sam's words" });
    await send(lead, { authResults: null });
    await scrubReplyDataWith(db, lead, "owner-1", LATER);
    const open = await listHeld(db);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ leadId: other, from: "sam@example.org", body: "Sam's words" });
  });
});

describe("Delete personal data: the other lead reply tables", () => {
  it("empties the sorting reasons, ends a wait for approval, and empties the reasons in the two sorting audit entries", async () => {
    await sortLeadWith({ db, binding: null, mode: "rules", approvalQueue: true }, lead, { fullName: "Pat Example", description: "My father died and my son, age 9, was hurt.", locale: "en" }, NOW);
    await sortLeadWith({ db, binding: null, mode: "rules", approvalQueue: true }, other, { fullName: "Sam Example", description: "My mother died in the crash.", locale: "en" }, NOW);
    expect((await listPending(db)).map((p) => p.leadId).sort()).toEqual([lead, other].sort());

    await scrubReplyDataWith(db, lead, "owner-1", LATER);

    expect(sqlite.prepare("SELECT class, reasons, approval, approval_by, approval_at FROM lead_triage WHERE lead_id = ?").get(lead)).toEqual({
      class: "important",
      reasons: "[]",
      approval: "dropped",
      approval_by: "owner-1",
      approval_at: LATER.toISOString(),
    });
    expect(sqlite.prepare("SELECT diff FROM audit_log WHERE entity_id = ? AND action = 'lead_sorted'").get(lead)).toEqual({ diff: "{}" });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ?", lead)).toBe(1);
    // The other enquiry keeps its reasons, its wait and its audit entry.
    expect((await listPending(db)).map((p) => p.leadId)).toEqual([other]);
    expect(sqlite.prepare("SELECT reasons FROM lead_triage WHERE lead_id = ?").get(other)).toEqual({ reasons: '["death"]' });
    expect(String((sqlite.prepare("SELECT diff FROM audit_log WHERE entity_id = ?").get(other) as { diff: string }).diff)).toContain("death");
  });

  it("an approval already decided keeps who decided it", async () => {
    await sortLeadWith({ db, binding: null, mode: "rules", approvalQueue: true }, lead, { fullName: "Pat Example", description: "My father died.", locale: "en" }, NOW);
    sqlite.prepare("UPDATE lead_triage SET approval = 'sent', approval_by = 'staff-1', approval_at = ? WHERE lead_id = ?").run(NOW.toISOString(), lead);
    await scrubReplyDataWith(db, lead, "owner-1", LATER);
    expect(sqlite.prepare("SELECT reasons, approval, approval_by FROM lead_triage WHERE lead_id = ?").get(lead)).toEqual({ reasons: "[]", approval: "sent", approval_by: "staff-1" });
  });

  it("deletes the hash of the address kept for the 24 hour rule, on this enquiry and on any other row for the same address", async () => {
    const deps = { db, since: new Date("2026-01-01T00:00:00Z"), recipientAllowed: () => true, send: async () => ({ ok: true, id: "em" }), replyTo: async () => "intake@mmg-lawfirm.com" };
    await sendInstantNoteWith(deps, lead, NOW);
    await sendInstantNoteWith(deps, other, NOW);
    const again = addLead(sqlite, { email: "PAT@example.org", createdAt: NOW });
    await sendInstantNoteWith(deps, again, new Date(NOW.getTime() + 25 * 3_600_000));
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM lead_auto_notes")).toBe(3);
    await scrubReplyDataWith(db, lead, "owner-1", LATER);
    expect(sqlite.prepare("SELECT lead_id FROM lead_auto_notes").all()).toEqual([{ lead_id: other }]);
  });

  it("clears the sender's Message-ID on inbound mail already on the thread, and the unread count", async () => {
    await send(lead, {});
    await send(other, { from: "sam@example.org" });
    expect((await listInbox(db)).find((r) => r.leadId === lead)?.unread).toBe(1);
    await scrubReplyDataWith(db, lead, "owner-1", LATER);
    expect(sqlite.prepare("SELECT provider_id FROM lead_messages WHERE lead_id = ?").get(lead)).toEqual({ provider_id: null });
    expect(sqlite.prepare("SELECT provider_id FROM lead_messages WHERE lead_id = ?").get(other)).toEqual({ provider_id: "m2@example.org" });
    expect(sqlite.prepare("SELECT unread FROM lead_inbox_state WHERE lead_id = ?").get(lead)).toEqual({ unread: 0 });
    expect(sqlite.prepare("SELECT unread FROM lead_inbox_state WHERE lead_id = ?").get(other)).toEqual({ unread: 1 });
  });
});

describe("Delete personal data: how it runs", () => {
  it("a second run changes nothing and counts nothing", async () => {
    await send(lead, { authResults: null });
    await scrubReplyDataWith(db, lead, "owner-1", LATER);
    const before = everything();
    expect(await scrubReplyDataWith(db, lead, "owner-2", new Date("2026-12-30T00:00:00Z"))).toEqual({ ok: true, held: 0, state: "done" });
    expect(everything()).toBe(before);
  });

  it("is one batch: a failure in a later table leaves held mail as it was, and says so without quoting the database", async () => {
    await send(lead, { authResults: null });
    sqlite.exec("CREATE TRIGGER fail_notes BEFORE DELETE ON lead_auto_notes BEGIN SELECT RAISE(ABORT, 'pat@example.org'); END");
    sqlite.prepare("INSERT INTO lead_auto_notes (lead_id, email_key) VALUES (?, 'k')").run(lead);
    const result = await scrubReplyDataWith(db, lead, "owner-1", LATER);
    expect(result).toEqual({ ok: false, error: "The held mail and sorting data could not be deleted." });
    expect(heldRows()[0]).toMatchObject({ from_address: "pat@example.org", subject: "Secret subject", resolved_at: null });
  });

  it("a database without the migration has nothing to delete", async () => {
    const bare = new DatabaseSync(":memory:");
    bare.exec("CREATE TABLE leads (id TEXT PRIMARY KEY, email TEXT, merged_into TEXT)");
    expect(await scrubReplyDataWith(nodeD1(bare), lead, "owner-1", LATER)).toEqual({ ok: true, held: 0, state: "no-tables" });
  });
});
