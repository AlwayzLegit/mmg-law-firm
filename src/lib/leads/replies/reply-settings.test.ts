import { beforeEach, describe, expect, it } from "vitest";

import { FIRM } from "@/lib/constants";
import type { D1Like } from "@/lib/db/d1Client";
import { repliesTestDb } from "@/test/replies-db";

import {
  DEFAULT_CLIENT_FROM,
  EMPTY_SETTINGS,
  clientFromHeader,
  cleanFromName,
  fromEmailProblem,
  parseApprovers,
  readReplySettings,
  saveApprovers,
  saveClientSender,
} from "./reply-settings";

describe("the client-facing sender", () => {
  it("defaults to the firm's name and the site config's intake address", () => {
    expect(DEFAULT_CLIENT_FROM).toEqual({ name: FIRM.legalName, email: FIRM.intakeEmail });
    expect(clientFromHeader(EMPTY_SETTINGS)).toBe(`"${FIRM.legalName}" <${FIRM.intakeEmail}>`);
  });
  it("uses the stored name and address", () => {
    expect(clientFromHeader({ approverEmails: [], clientFromName: "MMG Intake", clientFromEmail: "Hello@mmg-lawfirm.com" })).toBe('"MMG Intake" <hello@mmg-lawfirm.com>');
  });
  it("only an address on the firm's own mail domain is taken", () => {
    expect(fromEmailProblem("hello@mmg-lawfirm.com")).toBeNull();
    expect(fromEmailProblem("hello@gmail.com")).toMatch(/must end in @mmg-lawfirm\.com/);
    expect(fromEmailProblem("hello@evil-mmg-lawfirm.com")).not.toBeNull();
    expect(fromEmailProblem("not an address")).not.toBeNull();
    expect(clientFromHeader({ approverEmails: [], clientFromName: null, clientFromEmail: "x@gmail.com" })).toContain(`<${FIRM.intakeEmail}>`);
  });
  it("a name cannot break out of the header", () => {
    expect(cleanFromName('Evil" <x@y.z>\r\nBcc: a@b.c')).toBe("Evil x@y.z Bcc: a@b.c");
    expect(clientFromHeader({ approverEmails: [], clientFromName: '"\r\n', clientFromEmail: null })).toBe(`"${FIRM.legalName}" <${FIRM.intakeEmail}>`);
  });
});

describe("the approver list", () => {
  it("reads a typed list; one bad entry refuses the whole list", () => {
    expect(parseApprovers("A@mmg-lawfirm.com, b@x.org\nb@x.org")).toEqual(["a@mmg-lawfirm.com", "b@x.org"]);
    expect(parseApprovers("")).toEqual([]);
    expect(parseApprovers("a@x.org, nope")).toBeNull();
  });

  describe("stored", () => {
    let db: D1Like;
    beforeEach(() => {
      ({ db } = repliesTestDb());
    });
    it("is empty by default, and empty without a database", async () => {
      expect(await readReplySettings(db)).toEqual(EMPTY_SETTINGS);
      expect(await readReplySettings(null)).toEqual(EMPTY_SETTINGS);
    });
    it("saving one setting keeps the other", async () => {
      await saveApprovers(db, ["a@x.org"], "u1");
      await saveClientSender(db, { name: "MMG Intake", email: "hello@mmg-lawfirm.com" }, "u1");
      await saveApprovers(db, ["a@x.org", "b@x.org"], "u1");
      expect(await readReplySettings(db)).toEqual({ approverEmails: ["a@x.org", "b@x.org"], clientFromName: "MMG Intake", clientFromEmail: "hello@mmg-lawfirm.com" });
    });
  });
});
