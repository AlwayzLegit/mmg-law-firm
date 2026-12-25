import { describe, expect, it, vi } from "vitest";

import { count, repliesTestDb } from "@/test/replies-db";

import { runRepliesSelftest, type SelftestDeps } from "./selftest";

const ENV = { LEAD_TEST_RECIPIENTS: "delivered@resend.dev" };
const STAGING = "https://staging.mmg-lawfirm.com";

describe("the staging selftest", () => {
  it("passes every check on the real schema, sends only to the test address, and cleans up", async () => {
    const { sqlite, db } = repliesTestDb();
    const sendEmail = vi.fn<SelftestDeps["sendEmail"]>(async () => ({ ok: true, id: "em_1" }));
    const result = await runRepliesSelftest({ db, env: ENV, siteUrl: STAGING, secret: null, sendEmail });
    expect(result).toMatchObject({ ok: true, cleaned: true, realKey: false });
    if (!("checks" in result)) throw new Error("no checks");
    expect(Object.entries(result.checks).filter(([, v]) => !v)).toEqual([]);
    expect(Object.keys(result.checks).length).toBeGreaterThanOrEqual(18);
    expect(sendEmail.mock.calls.map(([m]) => m.to)).toEqual(["delivered@resend.dev"]);
    for (const table of ["leads", "lead_messages", "lead_triage", "lead_auto_notes", "lead_reply_keys", "lead_inbox_state", "lead_mail_held"]) {
      expect(count(sqlite, `SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
    }
    // The answer holds no address.
    expect(JSON.stringify(result)).not.toContain("@");
  });

  it("refuses the production host before touching anything", async () => {
    const { sqlite, db } = repliesTestDb();
    const sendEmail = vi.fn();
    for (const url of ["https://www.mmg-lawfirm.com", "https://mmg-lawfirm.com"]) {
      expect(await runRepliesSelftest({ db, env: ENV, siteUrl: url, secret: null, sendEmail })).toEqual({ ok: false, reason: "refused on production" });
    }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log")).toBe(0);
  });

  it("says so when there is no test address or the migration is missing", async () => {
    const { db } = repliesTestDb();
    expect(await runRepliesSelftest({ db, env: {}, siteUrl: STAGING, secret: null, sendEmail: vi.fn() })).toEqual({ ok: false, reason: "no test address in LEAD_TEST_RECIPIENTS" });
    const { DatabaseSync } = await import("node:sqlite");
    const { nodeD1 } = await import("@/test/node-d1");
    const bare = nodeD1(new DatabaseSync(":memory:"));
    expect(await runRepliesSelftest({ db: bare, env: ENV, siteUrl: STAGING, secret: null, sendEmail: vi.fn() })).toEqual({ ok: false, reason: "migration 0003 not applied" });
  });

  it("fails, and still cleans up, when the mail send fails", async () => {
    const { sqlite, db } = repliesTestDb();
    const result = await runRepliesSelftest({ db, env: ENV, siteUrl: STAGING, secret: "k".repeat(40), sendEmail: async () => ({ ok: false, error: "no key" }) });
    expect(result).toMatchObject({ ok: false, cleaned: true, realKey: true });
    expect("checks" in result && result.checks.noteSentToTestAddress).toBe(false);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM leads")).toBe(0);
  });
});
