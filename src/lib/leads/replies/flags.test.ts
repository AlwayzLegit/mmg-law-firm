import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseJsonc } from "../../../../scripts/deploy/staging-isolation.mjs";
import {
  INBOX_DOMAIN,
  INBOX_DOMAIN_STAGING,
  clientRecipientAllowed,
  inboxDomainFor,
  isProductionSite,
  readFlags,
  testRecipients,
} from "./flags";

const STAGING = "https://staging.mmg-lawfirm.com";
const PROD = "https://www.mmg-lawfirm.com";

describe("the five switches", () => {
  it("are all off when nothing is set", () => {
    expect(readFlags({})).toEqual({
      instantNoteSince: null,
      sorting: "off",
      approvalQueue: false,
      inbox: false,
      clientSender: false,
    });
  });

  it("each turns on by its own var and no other", () => {
    expect(readFlags({ LEAD_SORTING: "on" }).sorting).toBe("on");
    expect(readFlags({ LEAD_SORTING: "rules" }).sorting).toBe("rules");
    expect(readFlags({ LEAD_SORTING: "1" }).sorting).toBe("off");
    expect(readFlags({ LEAD_APPROVAL_QUEUE: "on" })).toMatchObject({ approvalQueue: true, inbox: false, clientSender: false });
    expect(readFlags({ LEAD_INBOX: "ON " })).toMatchObject({ approvalQueue: false, inbox: true });
    expect(readFlags({ LEAD_CLIENT_SENDER: "on" })).toMatchObject({ clientSender: true, inbox: false });
    expect(readFlags({ LEAD_INBOX: "true" }).inbox).toBe(false);
  });

  it("the instant note needs a full ISO time; anything else is off", () => {
    expect(readFlags({ LEAD_INSTANT_NOTE_SINCE: "2026-12-26T00:00:00Z" }).instantNoteSince?.toISOString()).toBe("2026-12-26T00:00:00.000Z");
    for (const v of ["on", "1", "2026-12-26", "", "soon"]) {
      expect(readFlags({ LEAD_INSTANT_NOTE_SINCE: v }).instantNoteSince).toBeNull();
    }
  });
});

describe("the staging recipient guard", () => {
  const env = { LEAD_TEST_RECIPIENTS: "delivered@resend.dev, +15555550100" };

  it("knows only the exact production hosts as production", () => {
    expect(isProductionSite(PROD)).toBe(true);
    expect(isProductionSite("https://mmg-lawfirm.com")).toBe(true);
    for (const url of [STAGING, "https://mmg-law-firm-staging.example.workers.dev", "http://localhost:3000", "", undefined, "not a url", "https://www.mmg-lawfirm.com.evil.example"]) {
      expect(isProductionSite(url)).toBe(false);
    }
  });

  it("staging never writes to an address that is not on the test list", () => {
    for (const email of ["real.person@gmail.com", "xdelivered@resend.dev", "delivered@resend.dev.evil.example", "someone@resend.dev", "intake@mmg-lawfirm.com"]) {
      expect(clientRecipientAllowed(env, STAGING, { email })).toEqual({ allowed: false, reason: "staging-recipient-not-allowed" });
    }
    expect(clientRecipientAllowed(env, STAGING, { email: " Delivered@Resend.dev " })).toEqual({ allowed: true });
  });

  it("staging never texts a number that is not on the test list", () => {
    expect(clientRecipientAllowed(env, STAGING, { phone: "+12025550123" }).allowed).toBe(false);
    expect(clientRecipientAllowed(env, STAGING, { phone: "+15555550100" }).allowed).toBe(true);
    // An email is judged as an email: a listed phone does not let it through.
    expect(clientRecipientAllowed(env, STAGING, { email: "real@gmail.com", phone: "+15555550100" }).allowed).toBe(false);
  });

  it("fails closed: no list, or an unknown host, sends to no one", () => {
    expect(clientRecipientAllowed({}, STAGING, { email: "delivered@resend.dev" }).allowed).toBe(false);
    expect(clientRecipientAllowed({}, undefined, { email: "a@b.co" }).allowed).toBe(false);
    expect(clientRecipientAllowed(env, "https://preview.example.com", { email: "real@gmail.com" }).allowed).toBe(false);
    expect(testRecipients({ LEAD_TEST_RECIPIENTS: "*, @, 123" })).toEqual({ emails: ["@"], phones: [] });
    expect(clientRecipientAllowed({ LEAD_TEST_RECIPIENTS: "*" }, STAGING, { email: "real@gmail.com" }).allowed).toBe(false);
  });

  it("production is not limited by the list", () => {
    expect(clientRecipientAllowed({}, PROD, { email: "real.person@gmail.com" })).toEqual({ allowed: true });
  });

  it("each site has its own inbox domain", () => {
    expect(inboxDomainFor(PROD)).toBe(INBOX_DOMAIN);
    expect(inboxDomainFor(STAGING)).toBe(INBOX_DOMAIN_STAGING);
    expect(inboxDomainFor(undefined)).toBe(INBOX_DOMAIN_STAGING);
  });
});

describe("wrangler.jsonc", () => {
  const config = parseJsonc(readFileSync(join(__dirname, "../../../../wrangler.jsonc"), "utf8")) as {
    vars: Record<string, string>;
    env: { staging: { vars: Record<string, string> } };
  };
  const NAMES = ["LEAD_INSTANT_NOTE_SINCE", "LEAD_SORTING", "LEAD_APPROVAL_QUEUE", "LEAD_INBOX", "LEAD_CLIENT_SENDER", "LEAD_TEST_RECIPIENTS"];

  it("production has sorting by rules, the instant note, the inbox and the client sender on, and nothing else", () => {
    const ON = ["LEAD_SORTING", "LEAD_INSTANT_NOTE_SINCE", "LEAD_INBOX", "LEAD_CLIENT_SENDER"];
    for (const name of NAMES.filter((n) => !ON.includes(n))) expect(config.vars).not.toHaveProperty(name);
    expect(config.vars.LEAD_SORTING).toBe("rules");
    const flags = readFlags(config.vars);
    expect(flags.instantNoteSince).not.toBeNull();
    expect(flags).toEqual({
      ...readFlags({}),
      sorting: "rules",
      inbox: true,
      clientSender: true,
      instantNoteSince: flags.instantNoteSince,
    });
  });

  it("staging's test list holds only Resend's test inbox", () => {
    const list = testRecipients(config.env.staging.vars);
    expect(list.phones).toEqual([]);
    expect(list.emails.length).toBeGreaterThan(0);
    for (const email of list.emails) expect(email).toMatch(/^[a-z+]+@resend\.dev$/);
    expect(isProductionSite(config.env.staging.vars.NEXT_PUBLIC_SITE_URL)).toBe(false);
  });
});
