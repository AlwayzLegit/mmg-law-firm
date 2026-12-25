import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import type { D1Like } from "@/lib/db/d1Client";
import { addLead, count, repliesTestDb } from "@/test/replies-db";

import { listHeld, listInbox, markRead, receiveMailWith, resolveHeld, senderVerdict, stripQuoted, unreadTotals, type InboundMail } from "./inbound";
import { newReplyKey, replyAddress, replyAddressForLead } from "./reply-address";

const SECRET = "s".repeat(40);
const DOMAIN = "inbox-staging.mmg-lawfirm.com";
const NOW = new Date("2026-12-27T12:00:00Z");
const PASS = "mx.cloudflare.net; spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=pass header.from=example.org";

describe("stripping quoted text", () => {
  it.each([
    ["Thanks, call me.\n\nOn Mon, Dec 21, 2026 at 9:00 AM MMG Law Firm <x@y.z> wrote:\n> Hello", "Thanks, call me."],
    ["Yes.\n\nOn Mon, Dec 21, 2026 at 9:00 AM MMG Law Firm\n<reply@inbox.example> wrote:\n> Hello", "Yes."],
    ["Sure\n\n-----Original Message-----\nFrom: a\nold", "Sure"],
    ["OK\n\n________________________________\nFrom: MMG\nSent: Monday\nold", "OK"],
    ["Fine\n\nFrom: MMG Law Firm <a@b.c>\nSent: Monday\nTo: me\nold", "Fine"],
    ["Line one\n\n> quoted\n> more", "Line one"],
    ["Gracias.\n\nEl lun, 21 dic 2026 a las 9:00, MMG Law Firm escribió:\n> Hola", "Gracias."],
    ["See below\n\n---------- Forwarded message ----------\nFrom: x", "See below"],
  ])("%j", (input, want) => {
    expect(stripQuoted(input)).toBe(want);
  });
  it("keeps a line that only begins with > when text follows it", () => {
    expect(stripQuoted("> their question\nMy answer below it")).toBe("> their question\nMy answer below it");
  });
  it("never stores an empty message", () => {
    expect(stripQuoted("> only a quote").length).toBeGreaterThan(0);
  });
});

describe("the sender check", () => {
  it("passes only on Cloudflare's own dmarc=pass", () => {
    expect(senderVerdict(PASS)).toBe("pass");
    expect(senderVerdict("mx.cloudflare.net 1; dmarc=pass")).toBe("pass");
    for (const v of [
      null,
      "",
      "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=fail",
      "mx.cloudflare.net; spf=pass; dkim=pass",
      "mx.evil.example; dmarc=pass",
      "evil.mx.cloudflare.net; dmarc=pass",
      "mx.cloudflare.net; dmarc=passed-not",
      "dmarc=pass",
    ]) {
      expect(senderVerdict(v), String(v)).toBe("unverified");
    }
  });
});

describe("receiving mail", () => {
  let sqlite: DatabaseSync;
  let db: D1Like;
  let notify: ReturnType<typeof vi.fn<(id: string) => Promise<unknown>>>;
  let lead: string;
  let address: string;
  beforeEach(async () => {
    ({ sqlite, db } = repliesTestDb());
    notify = vi.fn(async () => undefined);
    lead = addLead(sqlite, { email: "pat@example.org" });
    address = await replyAddressForLead(db, SECRET, lead, DOMAIN);
  });
  const deps = () => ({ db, secret: SECRET as string | null, domain: DOMAIN, notify });
  const mail = (over: Partial<InboundMail> = {}): InboundMail => ({
    to: address,
    from: "Pat@Example.org",
    subject: "Re: your enquiry",
    text: "Here is my answer.\n\nOn Mon, Dec 21, 2026 at 9:00 AM MMG Law Firm wrote:\n> earlier",
    messageId: "<m1@example.org>",
    authResults: PASS,
    ...over,
  });
  const inbound = () => count(sqlite, "SELECT COUNT(*) AS n FROM lead_messages WHERE direction = 'inbound'");

  it("a verified reply goes on the thread, marks the enquiry unread and alerts the desk", async () => {
    expect(await receiveMailWith(deps(), mail(), NOW)).toEqual({ outcome: "thread", leadId: lead });
    const row = sqlite.prepare("SELECT * FROM lead_messages WHERE lead_id = ?").get(lead) as Record<string, unknown>;
    expect(row).toMatchObject({ channel: "email", direction: "inbound", body: "Here is my answer.", subject: "Re: your enquiry", provider_id: "m1@example.org", author_id: null });
    expect(await unreadTotals(db)).toEqual({ unread: 1, held: 0 });
    expect(notify).toHaveBeenCalledExactlyOnceWith(lead);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'reply_received'", lead)).toBe(1);
    expect((await listInbox(db))[0]).toMatchObject({ leadId: lead, unread: 1 });
  });

  it("opening the enquiry reads it", async () => {
    await receiveMailWith(deps(), mail(), NOW);
    await receiveMailWith(deps(), mail({ messageId: "<m2@example.org>" }), NOW);
    expect((await unreadTotals(db)).unread).toBe(2);
    expect(await markRead(db, lead, "u1", NOW)).toBe(true);
    expect((await unreadTotals(db)).unread).toBe(0);
    expect(await markRead(db, lead, "u1", NOW)).toBe(false);
  });

  it("the same message twice is stored once", async () => {
    await receiveMailWith(deps(), mail(), NOW);
    expect(await receiveMailWith(deps(), mail(), NOW)).toEqual({ outcome: "duplicate" });
    expect(inbound()).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a sender who is not the enquirer", { from: "stranger@example.net" }, "sender-mismatch"],
    ["a spoofed sender (the right From, failed checks)", { authResults: "mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail" }, "sender-unverified"],
    ["a sender with no verdict at all", { authResults: null }, "sender-unverified"],
    ["a verdict that is not Cloudflare's", { authResults: "mx.attacker.example; dmarc=pass" }, "sender-unverified"],
    ["an address that is not a reply address", { to: `intake@${DOMAIN}` }, "not-inbox-address"],
    ["mail for another domain", { to: "reply+aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@inbox.mmg-lawfirm.com" }, "not-inbox-address"],
  ] as const)("%s goes to the holding list, never onto the enquiry", async (_name, over, reason) => {
    expect(await receiveMailWith(deps(), mail(over), NOW)).toEqual({ outcome: "held", reason });
    expect(inbound()).toBe(0);
    expect(await unreadTotals(db)).toEqual({ unread: 0, held: 1 });
    expect(notify).not.toHaveBeenCalled();
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'reply_held'")).toBe(1);
  });

  it("a forged token and an unknown token are held", async () => {
    const forged = address.replace(/.@/, (m) => (m[0] === "a" ? "b@" : "a@"));
    expect(await receiveMailWith(deps(), mail({ to: forged }), NOW)).toEqual({ outcome: "held", reason: "bad-signature" });
    const unknown = await replyAddress(SECRET, newReplyKey(), DOMAIN);
    expect(await receiveMailWith(deps(), mail({ to: unknown, messageId: "<m9@example.org>" }), NOW)).toEqual({ outcome: "held", reason: "unknown-key" });
    expect(inbound()).toBe(0);
  });

  it("with no signing key every message is held", async () => {
    expect(await receiveMailWith({ ...deps(), secret: null }, mail(), NOW)).toEqual({ outcome: "held", reason: "bad-signature" });
    expect(inbound()).toBe(0);
  });

  it("a reply to a merged enquiry lands on the one it was merged into", async () => {
    const target = addLead(sqlite, { email: "pat@example.org" });
    sqlite.prepare("UPDATE leads SET merged_into = ? WHERE id = ?").run(target, lead);
    expect(await receiveMailWith(deps(), mail(), NOW)).toEqual({ outcome: "thread", leadId: target });
  });

  it("attachments are counted, not kept", async () => {
    await receiveMailWith(deps(), mail({ attachmentCount: 2 }), NOW);
    const row = sqlite.prepare("SELECT body FROM lead_messages WHERE direction = 'inbound'").get() as { body: string };
    expect(row.body).toContain("[2 attachments not kept.");
  });

  it("held mail can be attached by a person, or dismissed", async () => {
    await receiveMailWith(deps(), mail({ authResults: null }), NOW);
    await receiveMailWith(deps(), mail({ from: "stranger@example.net", messageId: "<m3@example.org>" }), NOW);
    const held = await listHeld(db);
    expect(held).toHaveLength(2);
    const unverified = held.find((h) => h.reason === "sender-unverified")!;
    const stranger = held.find((h) => h.reason === "sender-mismatch")!;
    expect(await resolveHeld(db, { id: unverified.id, action: "attach", userId: "u1" })).toMatchObject({ ok: true });
    expect(inbound()).toBe(1);
    expect(await resolveHeld(db, { id: stranger.id, action: "dismiss", userId: "u1" })).toMatchObject({ ok: true });
    expect(inbound()).toBe(1);
    expect(await listHeld(db)).toEqual([]);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('held_reply_attached', 'held_reply_dismissed')")).toBe(2);
  });

  describe("attaching held mail is all or nothing", () => {
    const heldRow = (id: string) => sqlite.prepare("SELECT resolved_at, resolution FROM lead_mail_held WHERE id = ?").get(id) as { resolved_at: string | null; resolution: string | null };
    const holdOne = async () => {
      await receiveMailWith(deps(), mail({ authResults: null }), NOW);
      return (await listHeld(db))[0].id;
    };

    it("a failed thread insert leaves the message on the holding list, and a retry attaches it", async () => {
      const id = await holdOne();
      sqlite.exec("CREATE TRIGGER fail_thread BEFORE INSERT ON lead_messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const failed = await resolveHeld(db, { id, action: "attach", userId: "u1" }, NOW);
      expect(failed).toEqual({ ok: false, error: "This message could not be attached. It is still on the holding list; try again." });
      expect(heldRow(id)).toEqual({ resolved_at: null, resolution: null });
      expect((await listHeld(db)).map((h) => h.id)).toEqual([id]);
      expect(inbound()).toBe(0);
      expect((await unreadTotals(db)).unread).toBe(0);
      expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'held_reply_attached'")).toBe(0);

      sqlite.exec("DROP TRIGGER fail_thread");
      expect(await resolveHeld(db, { id, action: "attach", userId: "u1" }, NOW)).toEqual({ ok: true, leadId: lead });
      expect(heldRow(id).resolution).toBe("attached");
      expect(inbound()).toBe(1);
      expect(await unreadTotals(db)).toEqual({ unread: 1, held: 0 });
    });

    it("a failure while marking the enquiry unread also undoes the thread insert", async () => {
      const id = await holdOne();
      sqlite.exec("CREATE TRIGGER fail_state BEFORE INSERT ON lead_inbox_state BEGIN SELECT RAISE(ABORT, 'no'); END");
      expect((await resolveHeld(db, { id, action: "attach", userId: "u1" }, NOW)).ok).toBe(false);
      expect(inbound()).toBe(0);
      expect(heldRow(id).resolved_at).toBeNull();
    });

    it("a second press attaches nothing more", async () => {
      const id = await holdOne();
      const [a, b] = await Promise.all([
        resolveHeld(db, { id, action: "attach", userId: "u1" }, NOW),
        resolveHeld(db, { id, action: "attach", userId: "u2" }, NOW),
      ]);
      expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
      expect(await resolveHeld(db, { id, action: "attach", userId: "u1" }, NOW)).toEqual({ ok: false, error: "This message was already handled." });
      expect(inbound()).toBe(1);
      expect((await unreadTotals(db)).unread).toBe(1);
    });

    it("the attached message keeps its text and says where it came from", async () => {
      const id = await holdOne();
      await resolveHeld(db, { id, action: "attach", userId: "u1" }, NOW);
      const row = sqlite.prepare("SELECT body, status, provider_id, subject FROM lead_messages WHERE direction = 'inbound'").get() as Record<string, unknown>;
      expect(row).toMatchObject({ status: "received", provider_id: "m1@example.org", subject: "Re: your enquiry" });
      expect(row.body).toBe("[Attached by hand from the holding list. Sent from pat@example.org.]\n\nHere is my answer.");
    });

    it("held mail that names no enquiry cannot be attached and stays open", async () => {
      await receiveMailWith(deps(), mail({ to: `intake@${DOMAIN}` }), NOW);
      const id = (await listHeld(db))[0].id;
      expect((await resolveHeld(db, { id, action: "attach", userId: "u1" }, NOW)).ok).toBe(false);
      expect(heldRow(id).resolved_at).toBeNull();
      expect(await resolveHeld(db, { id, action: "dismiss", userId: "u1" }, NOW)).toEqual({ ok: true, leadId: null });
      expect(heldRow(id).resolution).toBe("dismissed");
    });
  });
});
