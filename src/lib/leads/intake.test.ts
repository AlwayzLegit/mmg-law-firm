import { describe, expect, it } from "vitest";

import {
  detectSpam,
  escapeHtml,
  MIN_SUBMIT_MS,
  parseClientIp,
  submittedTooFast,
} from "./intake";

describe("parseClientIp", () => {
  it("takes the last hop of x-forwarded-for, never the first, which the client controls (MMG-21)", () => {
    expect(
      parseClientIp("203.0.113.5, 70.41.3.18, 150.172.238.178", null),
    ).toBe("150.172.238.178");
  });

  it("prefers cf-connecting-ip over a spoofed x-forwarded-for", () => {
    expect(parseClientIp("1.1.1.1", "2.2.2.2", "198.51.100.7")).toBe(
      "198.51.100.7",
    );
  });

  it("falls back to x-real-ip when forwarded is absent", () => {
    expect(parseClientIp(null, "198.51.100.7")).toBe("198.51.100.7");
  });

  it("accepts IPv6", () => {
    expect(parseClientIp("2001:db8::1", null)).toBe("2001:db8::1");
  });

  it("rejects a forged non-IP header as 'unknown'", () => {
    expect(parseClientIp("not-an-ip; DROP TABLE leads", null)).toBe("unknown");
  });

  it("returns 'unknown' when both headers are missing", () => {
    expect(parseClientIp(null, null)).toBe("unknown");
  });

  it("returns 'unknown' for an empty last forwarded hop", () => {
    expect(parseClientIp("1.2.3.4, ", null)).toBe("unknown");
  });

  it("caps the length so an over-long header can't poison the key", () => {
    const out = parseClientIp("1".repeat(100), null);
    expect(out.length).toBeLessThanOrEqual(45);
  });
});

describe("escapeHtml", () => {
  it("escapes all five significant characters", () => {
    expect(escapeHtml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });

  it("neutralizes a script-tag injection", () => {
    expect(escapeHtml("<script>alert(1)</script>")).toBe(
      "&lt;script&gt;alert(1)&lt;/script&gt;",
    );
  });

  it("leaves ordinary text untouched", () => {
    expect(escapeHtml("Jane Doe")).toBe("Jane Doe");
  });
});

describe("detectSpam", () => {
  it("flags a tripped honeypot regardless of other fields", () => {
    expect(detectSpam({ fullName: "Jane Doe", company: "buy-now" })).toBe(true);
  });

  it("ignores an empty / whitespace-only honeypot", () => {
    expect(detectSpam({ fullName: "Jane Doe", company: "   " })).toBe(false);
  });

  // MMG-11: the form's field is hp_q7 now; "company" is the old name, still read.
  it("flags the renamed honeypot field", () => {
    expect(detectSpam({ fullName: "Jane Doe", honeypot: "buy-now" })).toBe(true);
    expect(detectSpam({ fullName: "Jane Doe", honeypot: "   " })).toBe(false);
  });

  it("flags a form sent faster than a person can, and nothing else about timing", () => {
    expect(detectSpam({ fullName: "Jane Doe", elapsedMs: 0 })).toBe(true);
    expect(detectSpam({ fullName: "Jane Doe", elapsedMs: MIN_SUBMIT_MS - 1 })).toBe(true);
    expect(detectSpam({ fullName: "Jane Doe", elapsedMs: MIN_SUBMIT_MS })).toBe(false);
    expect(detectSpam({ fullName: "Jane Doe", elapsedMs: 45_000 })).toBe(false);
    // Absent (an older client, a held enquiry) is never "too fast".
    expect(detectSpam({ fullName: "Jane Doe" })).toBe(false);
    expect(detectSpam({ fullName: "Jane Doe", elapsedMs: null })).toBe(false);
    expect(submittedTooFast(Number.NaN)).toBe(false);
  });

  it("flags a URL in the name field", () => {
    expect(detectSpam({ fullName: "http://spam.example" })).toBe(true);
  });

  it("flags 3+ URLs in the description", () => {
    expect(
      detectSpam({
        fullName: "Jane Doe",
        description: "https://a.com https://b.com www.c.com",
      }),
    ).toBe(true);
  });

  it("allows exactly 2 URLs (threshold is 3)", () => {
    expect(
      detectSpam({
        fullName: "Jane Doe",
        description: "see https://a.com and https://b.com",
      }),
    ).toBe(false);
  });

  it("treats a clean submission as not spam", () => {
    expect(
      detectSpam({
        fullName: "Jane Doe",
        description: "Rear-ended at a red light.",
        company: "",
      }),
    ).toBe(false);
  });

  it("handles null/undefined optional fields", () => {
    expect(
      detectSpam({ fullName: "Jane Doe", description: null, company: null }),
    ).toBe(false);
  });
});
