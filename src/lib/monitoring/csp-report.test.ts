import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_FORWARDS_PER_MINUTE,
  MAX_REPORT_BYTES,
  readCappedReport,
  resetForwardBudget,
  takeForwardBudget,
} from "./csp-report";

// Audit MMG-L4: the CSP collector cannot be used to spend the Sentry quota.
describe("readCappedReport", () => {
  it("reads a small body", async () => {
    const req = new Request("https://x.test/api/csp-report", {
      method: "POST",
      body: '{"csp-report":{}}',
    });
    expect(await readCappedReport(req)).toBe('{"csp-report":{}}');
  });

  it("drops a body over 8 KB, by its declared length or by what arrives", async () => {
    expect(MAX_REPORT_BYTES).toBe(8192);
    const declared = new Request("https://x.test/api/csp-report", {
      method: "POST",
      headers: { "content-length": "9000" },
      body: "{}",
    });
    expect(await readCappedReport(declared)).toBeNull();
    const big = new Request("https://x.test/api/csp-report", {
      method: "POST",
      body: "x".repeat(MAX_REPORT_BYTES + 1),
    });
    expect(await readCappedReport(big)).toBeNull();
  });
});

describe("takeForwardBudget", () => {
  afterEach(() => resetForwardBudget());

  it("forwards 20 a minute, then none until the minute is over", () => {
    expect(MAX_FORWARDS_PER_MINUTE).toBe(20);
    const t = 1_000_000;
    for (let i = 0; i < MAX_FORWARDS_PER_MINUTE; i++) {
      expect(takeForwardBudget(t + i)).toBe(true);
    }
    expect(takeForwardBudget(t + 30_000)).toBe(false);
    expect(takeForwardBudget(t + 60_000)).toBe(true);
  });
});
