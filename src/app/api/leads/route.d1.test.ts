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
function request(body: unknown = fixture) {
  return new NextRequest("https://example.test/api/leads", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "203.0.113.7",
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
