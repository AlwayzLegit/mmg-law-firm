import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import type { D1Like } from "@/lib/db/d1Client";
import { addLead, count, repliesTestDb } from "@/test/replies-db";

import { checkReplyAddress, leadForReplyKey, newReplyKey, replyAddress, replyAddressForLead } from "./reply-address";

const SECRET = "s".repeat(40);
const DOMAIN = "inbox-staging.mmg-lawfirm.com";

describe("the per-enquiry reply address", () => {
  it("is reply+<key><signature>@<inbox domain> and verifies", async () => {
    const key = newReplyKey();
    const address = await replyAddress(SECRET, key, DOMAIN);
    expect(address).toMatch(/^reply\+[a-z2-7]{32}@inbox-staging\.mmg-lawfirm\.com$/);
    expect(await checkReplyAddress(SECRET, address, DOMAIN)).toEqual({ ok: true, key });
    expect(await checkReplyAddress(SECRET, `  ${address.toUpperCase()} `, DOMAIN)).toEqual({ ok: true, key });
  });

  it("refuses a changed key, a changed signature, another secret and another domain", async () => {
    const key = newReplyKey();
    const address = await replyAddress(SECRET, key, DOMAIN);
    const flip = (i: number) => address.slice(0, i) + (address[i] === "a" ? "b" : "a") + address.slice(i + 1);
    expect(await checkReplyAddress(SECRET, flip(6), DOMAIN)).toEqual({ ok: false, reason: "bad-signature" });
    expect(await checkReplyAddress(SECRET, flip(6 + 31), DOMAIN)).toEqual({ ok: false, reason: "bad-signature" });
    expect(await checkReplyAddress("t".repeat(40), address, DOMAIN)).toEqual({ ok: false, reason: "bad-signature" });
    expect(await checkReplyAddress(SECRET, address, "inbox.mmg-lawfirm.com")).toEqual({ ok: false, reason: "not-inbox-address" });
    for (const other of ["reply@" + DOMAIN, "intake@mmg-lawfirm.com", "reply+short@" + DOMAIN, "", "no-at-sign"]) {
      expect((await checkReplyAddress(SECRET, other, DOMAIN)).ok).toBe(false);
    }
  });

  describe("for a stored enquiry", () => {
    let sqlite: DatabaseSync;
    let db: D1Like;
    beforeEach(() => {
      ({ sqlite, db } = repliesTestDb());
    });

    it("is stable, does not hold the raw id, and leads back to the enquiry", async () => {
      const id = addLead(sqlite);
      const a = await replyAddressForLead(db, SECRET, id, DOMAIN);
      const b = await replyAddressForLead(db, SECRET, id, DOMAIN);
      expect(a).toBe(b);
      expect(count(sqlite, "SELECT COUNT(*) AS n FROM lead_reply_keys")).toBe(1);
      expect(a).not.toContain(id);
      expect(a).not.toContain(id.replace(/-/g, ""));
      const checked = await checkReplyAddress(SECRET, a, DOMAIN);
      expect(checked.ok && (await leadForReplyKey(db, checked.key))).toBe(id);
    });

    it("each enquiry has its own address; an unknown key leads nowhere", async () => {
      const a = await replyAddressForLead(db, SECRET, addLead(sqlite), DOMAIN);
      const b = await replyAddressForLead(db, SECRET, addLead(sqlite), DOMAIN);
      expect(a).not.toBe(b);
      expect(await leadForReplyKey(db, newReplyKey())).toBeNull();
    });
  });
});
