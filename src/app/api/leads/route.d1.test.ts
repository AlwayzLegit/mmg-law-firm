import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { nodeD1 } from "@/test/node-d1";

// MMG-9: the end state of the move off Supabase is DATA_PROVIDER=d1 with the
// Supabase variables removed. The lead route must then store the enquiry in D1.
// Before the fix it tested the Supabase variables, skipped the store and still
// answered a thank-you. This file runs the real route, the real service client
// and the real D1 query client over Node's SQLite; only the outside world
// (Turnstile, the rate limit, email, texts, the Leads board) is mocked.

let binding: unknown;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({ env: binding ? { DB: binding } : {} }),
}));

const mocks = vi.hoisted(() => ({
  notifyDesk: vi.fn(async () => null),
  limit: vi.fn(),
  turnstile: vi.fn(),
  sendPointer: vi.fn(),
  recordEvent: vi.fn(),
  recordLastStored: vi.fn(),
}));
// No Supabase variable at all.
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/supabase/server", () => ({
  isSupabaseConfigured: () => false,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.limit }));
vi.mock("@/lib/turnstile", () => ({ verifyTurnstile: mocks.turnstile }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/sms/twilio", () => ({ sendSms: vi.fn() }));
vi.mock("@/lib/after-response", () => ({
  runAfterResponse: (_label: string, task: () => Promise<unknown>) => {
    void task().catch(() => {});
  },
}));
vi.mock("@/lib/leads/pointer", () => ({ sendPointer: mocks.sendPointer }));
vi.mock("@/lib/push/site", () => ({ notifyDesk: mocks.notifyDesk }));
vi.mock("@/lib/leads/lead-events", () => ({
  recordLeadEvent: mocks.recordEvent,
  recordLastStored: mocks.recordLastStored,
}));

import { POST } from "./route";

const SCHEMA_SQL = readFileSync(
  join(process.cwd(), "migrations/d1/0001_schema.sql"),
  "utf8",
);

const fixture = {
  full_name: "Test Fixture",
  phone: "202-555-0123",
  consent_contact: true,
  turnstileToken: "unit-test-only",
};
function request(
  body: unknown = fixture,
  headers: Record<string, string> = { "cf-connecting-ip": "203.0.113.7" },
) {
  return new NextRequest("https://example.test/api/leads", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("lead route in D1 mode with no Supabase variables (MMG-9)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.limit.mockResolvedValue({ allowed: true });
    mocks.turnstile.mockResolvedValue({ ok: true });
    mocks.sendPointer.mockResolvedValue("page");
    mocks.recordEvent.mockResolvedValue(true);
    mocks.recordLastStored.mockResolvedValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    binding = undefined;
  });

  it("stores the enquiry in D1 and acknowledges it as stored", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const raw = new DatabaseSync(":memory:");
    raw.exec(SCHEMA_SQL);
    binding = nodeD1(raw);

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, persisted: true });

    const rows = raw
      .prepare("SELECT full_name, status, consent_contact FROM leads")
      .all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0].full_name).toBe("Test Fixture");
    expect(rows[0].status).toBe("new");
    expect(Number(rows[0].consent_contact)).toBe(1);
    expect(mocks.recordEvent).not.toHaveBeenCalled();
  });

  // MMG-M10: a double click or a retry must not store the enquiry twice.
  it("answers the same enquiry sent again within 10 minutes as stored, with no second row", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const raw = new DatabaseSync(":memory:");
    raw.exec(SCHEMA_SQL);
    binding = nodeD1(raw);

    expect(await (await POST(request())).json()).toEqual({ ok: true, persisted: true });
    expect(await (await POST(request())).json()).toEqual({ ok: true, persisted: true });
    const count = () =>
      (raw.prepare("SELECT COUNT(*) AS n FROM leads").get() as { n: number }).n;
    expect(count()).toBe(1);
    expect(mocks.sendPointer).toHaveBeenCalledTimes(1);
    // OPS-495: one phone alert for the enquiry, none for the same enquiry again.
    expect(mocks.notifyDesk).toHaveBeenCalledTimes(1);

    // Something different in it is a new enquiry.
    await POST(request({ ...fixture, description: "One more detail." }));
    expect(count()).toBe(2);
  });

  // MMG-M10: a visitor who fixes what tripped the spam check must reach the firm.
  it("stores a clean retry of an enquiry that was first flagged as spam", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const raw = new DatabaseSync(":memory:");
    raw.exec(SCHEMA_SQL);
    binding = nodeD1(raw);

    await POST(request({ ...fixture, hp_q7: "filled by a bot" }));
    await POST(request(fixture));
    const rows = raw
      .prepare("SELECT status FROM leads ORDER BY status")
      .all() as { status: string }[];
    expect(rows.map((r) => r.status)).toEqual(["new", "spam"]);
    expect(mocks.sendPointer).toHaveBeenCalledTimes(1);
  });

  // MMG-21: the first x-forwarded-for hop is whatever the client typed.
  it("keys the rate limit and stores consent_ip from cf-connecting-ip, not a spoofed x-forwarded-for", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const raw = new DatabaseSync(":memory:");
    raw.exec(SCHEMA_SQL);
    binding = nodeD1(raw);

    await POST(
      request(fixture, {
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "1.1.1.1, 198.51.100.20",
      }),
    );
    // Without Cloudflare's header: the last hop, which a proxy wrote, never the first.
    await POST(
      request(
        { ...fixture, full_name: "Second Fixture" },
        { "x-forwarded-for": "1.1.1.1, 198.51.100.20" },
      ),
    );

    // MMG-M8: an attempt counter before parsing, the enquiry counter after the checks.
    expect(mocks.limit.mock.calls.map((c) => c[0])).toEqual([
      "leads-attempt:203.0.113.7",
      "leads:203.0.113.7",
      "leads-attempt:198.51.100.20",
      "leads:198.51.100.20",
    ]);
    const ips = raw
      .prepare("SELECT consent_ip FROM leads ORDER BY full_name DESC")
      .all() as { consent_ip: string }[];
    expect(ips.map((r) => r.consent_ip)).toEqual([
      "203.0.113.7",
      "198.51.100.20",
    ]);
  });

  it("answers 500 db-insert-failed when D1 mode has no binding, so the front Worker holds it", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "db-insert-failed",
    });
    expect(mocks.recordEvent).toHaveBeenCalledWith(
      "not-stored",
      expect.stringMatching(/^ns-/),
    );
  });

  it("answers 500 db-insert-failed, never a success, when no data store is configured at all", async () => {
    vi.stubEnv("DATA_PROVIDER", "");
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "db-insert-failed",
    });
    expect(mocks.recordEvent).toHaveBeenCalledWith(
      "not-stored",
      expect.stringMatching(/^ns-/),
    );
  });

  it("still answers 400 for a bad body or a refused Turnstile token with no data store", async () => {
    vi.stubEnv("DATA_PROVIDER", "");
    expect(
      (await POST(request({ ...fixture, phone: "not a phone" }))).status,
    ).toBe(400);
    mocks.turnstile.mockResolvedValue({ ok: false, reason: "invalid" });
    expect((await POST(request())).status).toBe(400);
  });
});
