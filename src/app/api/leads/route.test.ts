import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  configured: vi.fn(),
  limit: vi.fn(),
  turnstile: vi.fn(),
  from: vi.fn(),
  insert: vi.fn(),
  single: vi.fn(),
  audit: vi.fn(),
  sendPointer: vi.fn(),
  recordEvent: vi.fn(),
  recordLastStored: vi.fn(),
  draftForLead: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  isSupabaseConfigured: mocks.configured,
}));
vi.mock("@/lib/supabase/admin", () => ({
  getServiceSupabase: () => ({ from: mocks.from }),
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.limit }));
vi.mock("@/lib/turnstile", () => ({ verifyTurnstile: mocks.turnstile }));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/sms/twilio", () => ({ sendSms: vi.fn() }));
vi.mock("@/lib/after-response", () => ({
  // Like the real helper (src/lib/after-response.ts): a task's own failure is logged, never thrown.
  runAfterResponse: (_label: string, task: () => Promise<unknown>) => {
    void task().catch(() => {});
  },
}));
vi.mock("@/lib/leads/pointer", () => ({ sendPointer: mocks.sendPointer }));
vi.mock("@/lib/leads/drafts", () => ({ draftForLead: mocks.draftForLead }));
vi.mock("@/lib/leads/lead-events", () => ({
  recordLeadEvent: mocks.recordEvent,
  recordLastStored: mocks.recordLastStored,
}));
import { POST } from "./route";

const fixture = {
  full_name: "Test Fixture",
  phone: "202-555-0123",
  consent_contact: true,
  turnstileToken: "unit-test-only",
};
function request(body: unknown = fixture) {
  return new NextRequest("https://example.test/api/leads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("lead persistence acknowledgement (all transports mocked)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.configured.mockReturnValue(true);
    mocks.limit.mockResolvedValue({ allowed: true });
    mocks.turnstile.mockResolvedValue({ ok: true });
    mocks.single.mockResolvedValue({
      data: { id: "private-stored-id" },
      error: null,
    });
    mocks.insert.mockReturnValue({
      select: () => ({ maybeSingle: mocks.single }),
    });
    mocks.audit.mockResolvedValue({ error: null });
    mocks.from.mockImplementation((table: string) => ({
      insert: table === "leads" ? mocks.insert : mocks.audit,
    }));
    mocks.sendPointer.mockResolvedValue("page");
    mocks.draftForLead.mockResolvedValue({ ok: true, chars: 100 });
    mocks.recordEvent.mockResolvedValue(true);
    mocks.recordLastStored.mockResolvedValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("acknowledges only an inserted row, without exposing its ID", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, persisted: true });
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.turnstile).toHaveBeenCalledTimes(1);
  });
  it("does not acknowledge the unconfigured stub", async () => {
    mocks.configured.mockReturnValue(false);
    expect(await (await POST(request())).json()).toEqual({
      ok: true,
      persisted: false,
    });
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it("does not assume storage when the insert returns no row", async () => {
    mocks.single.mockResolvedValue({ data: null, error: null });
    expect(await (await POST(request())).json()).toEqual({
      ok: true,
      persisted: false,
    });
  });
  it("preserves database failure", async () => {
    mocks.single.mockResolvedValue({
      data: null,
      error: { message: "fixture failure" },
    });
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "db-insert-failed",
    });
  });
  it("preserves rate limiting without storage", async () => {
    mocks.limit.mockResolvedValue({ allowed: false, retryAfterSeconds: 3600 });
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it("stores the real consent choice: unticked is accepted and stored as false", async () => {
    const response = await POST(
      request({ ...fixture, consent_contact: false }),
    );
    expect(response.status).toBe(200);
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.insert.mock.calls[0][0].consent_contact).toBe(false);
    expect(mocks.insert.mock.calls[0][0].consent_ts).toBeTruthy();
  });
  it("stores consent true when the box is ticked", async () => {
    expect((await POST(request())).status).toBe(200);
    expect(mocks.insert.mock.calls[0][0].consent_contact).toBe(true);
  });
  it("stores consent false when the field is absent", async () => {
    const { consent_contact: _omit, ...rest } = fixture;
    void _omit;
    expect((await POST(request(rest))).status).toBe(200);
    expect(mocks.insert.mock.calls[0][0].consent_contact).toBe(false);
  });
  it("preserves validation and CAPTCHA rejection", async () => {
    expect(
      (await POST(request({ ...fixture, phone: "not a phone" }))).status,
    ).toBe(400);
    expect(mocks.insert).not.toHaveBeenCalled();
    mocks.turnstile.mockResolvedValue({
      ok: false,
      reason: "invalid-input-response",
    });
    expect((await POST(request())).status).toBe(400);
    expect(mocks.insert).not.toHaveBeenCalled();
  });
  it("does not reveal the preserved spam classification", async () => {
    expect(
      await (await POST(request({ ...fixture, company: "honeypot" }))).json(),
    ).toEqual({ ok: true, persisted: true });
    expect(mocks.insert.mock.calls[0][0].status).toBe("spam");
  });
  it("sends one pointer for a stored enquiry, with the row id and no visitor data (OPS-372)", async () => {
    await POST(request());
    expect(mocks.sendPointer).toHaveBeenCalledTimes(1);
    const arg = mocks.sendPointer.mock.calls[0][0];
    expect(arg).toMatchObject({
      subjectId: "private-stored-id",
      source: "Form",
      adminPath: "/admin/leads/private-stored-id",
    });
    expect(JSON.stringify(arg)).not.toMatch(/Test Fixture|202-555-0123/);
    expect(mocks.recordLastStored).toHaveBeenCalledTimes(1);
    expect(mocks.recordEvent).not.toHaveBeenCalled();
  });
  it("sends no pointer for spam, and counts a refused store as not stored", async () => {
    await POST(request({ ...fixture, company: "honeypot" }));
    expect(mocks.sendPointer).not.toHaveBeenCalled();
    mocks.single.mockResolvedValue({
      data: null,
      error: { message: "fixture failure" },
    });
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.recordEvent).toHaveBeenCalledWith(
      "not-stored",
      expect.stringMatching(/^ns-/),
    );
    expect(mocks.sendPointer).not.toHaveBeenCalled();
  });
  it("drafts a reply after the pointer reached the board, from the submitted fields and no email or phone (OPS-379)", async () => {
    await POST(
      request({
        ...fixture,
        email: "visitor@example.test",
        description: "Rear-ended on the 134",
      }),
    );
    expect(mocks.draftForLead).toHaveBeenCalledTimes(1);
    const [id, fields] = mocks.draftForLead.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(id).toBe("private-stored-id");
    expect(fields).toMatchObject({
      fullName: "Test Fixture",
      description: "Rear-ended on the 134",
    });
    const sent = JSON.stringify(fields);
    expect(sent).not.toContain("visitor@example.test");
    expect(sent).not.toContain("202-555-0123");
    // the pointer goes first
    expect(mocks.sendPointer.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.draftForLead.mock.invocationCallOrder[0],
    );
  });
  it("makes no draft when the pointer did not reach the board, for spam, or when the store failed", async () => {
    mocks.sendPointer.mockResolvedValue(null);
    await POST(request());
    expect(mocks.draftForLead).not.toHaveBeenCalled();

    mocks.sendPointer.mockResolvedValue("page");
    await POST(request({ ...fixture, company: "honeypot" }));
    expect(mocks.draftForLead).not.toHaveBeenCalled();

    mocks.single.mockResolvedValue({
      data: null,
      error: { message: "fixture failure" },
    });
    await POST(request());
    expect(mocks.draftForLead).not.toHaveBeenCalled();
  });
  it("still answers 200 when the draft step fails", async () => {
    mocks.draftForLead.mockRejectedValue(new Error("crew-ai down"));
    const response = await POST(request());
    expect(response.status).toBe(200);
  });
  it("still answers when the pointer send fails", async () => {
    mocks.sendPointer.mockRejectedValue(new Error("binding down"));
    const response = await POST(request());
    expect(response.status).toBe(200);
  });
});
