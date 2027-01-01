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
  env: {} as Record<string, string>,
  site: { url: "http://localhost:3000" },
  sendPointer: vi.fn(),
  recordEvent: vi.fn(),
  recordLastStored: vi.fn(),
  draftForLead: vi.fn(),
  prepForLead: vi.fn(),
  notifyDesk: vi.fn(),
  onNewLead: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  isSupabaseConfigured: mocks.configured,
}));
vi.mock("@/lib/supabase/admin", () => ({
  getServiceSupabase: () => ({ from: mocks.from }),
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.limit }));
vi.mock("@/lib/turnstile", () => ({ verifyTurnstile: mocks.turnstile }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/seo/canonical", () => ({ siteUrl: () => mocks.site.url }));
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
vi.mock("@/lib/leads/intake-prep-store", () => ({
  prepForLead: mocks.prepForLead,
}));
vi.mock("@/lib/leads/replies/site", () => ({ onNewLead: mocks.onNewLead }));
vi.mock("@/lib/push/site", () => ({ notifyDesk: mocks.notifyDesk }));
vi.mock("@/lib/leads/lead-events", () => ({
  recordLeadEvent: mocks.recordEvent,
  recordLastStored: mocks.recordLastStored,
}));
import { sendEmail } from "@/lib/email/resend";
import { sendSms } from "@/lib/sms/twilio";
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
    mocks.prepForLead.mockResolvedValue({ ok: false, reason: "off" });
    mocks.recordEvent.mockResolvedValue(true);
    mocks.recordLastStored.mockResolvedValue(true);
    mocks.notifyDesk.mockResolvedValue("sent");
    mocks.onNewLead.mockResolvedValue({ sort: null, note: null });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    for (const k of Object.keys(mocks.env)) delete mocks.env[k];
    mocks.site.url = "http://localhost:3000";
  });
  afterEach(() => vi.restoreAllMocks());

  it("acknowledges only an inserted row, without exposing its ID", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, persisted: true });
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.turnstile).toHaveBeenCalledTimes(1);
  });
  it("answers 500, never a thank-you, when no data store is configured (MMG-9)", async () => {
    mocks.configured.mockReturnValue(false);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "db-insert-failed",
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
  it("counts a failed attempt only toward the wide attempt limit, never toward the 5 enquiries (MMG-M8)", async () => {
    const res = await POST(request({ ...fixture, phone: "12" }));
    expect(res.status).toBe(400);
    expect(
      mocks.limit.mock.calls.map((c) => [String(c[0]).split(":")[0], c[1]]),
    ).toEqual([["leads-attempt", 20]]);
    mocks.limit.mockClear();
    mocks.turnstile.mockResolvedValueOnce({
      ok: false,
      reason: "invalid-input-response",
    });
    expect((await POST(request())).status).toBe(400);
    expect(
      mocks.limit.mock.calls.map((c) => String(c[0]).split(":")[0]),
    ).toEqual(["leads-attempt"]);
  });
  it("does not tell the client why the verification failed, and asks for the form's action (MMG-M10)", async () => {
    mocks.turnstile.mockResolvedValueOnce({
      ok: false,
      reason: "invalid-input-secret",
    });
    const response = await POST(request());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      ok: false,
      error: "turnstile-failed",
    });
    expect(mocks.turnstile.mock.calls[0][2]).toBe("lead-form");
  });
  it("counts a checked enquiry toward the limit of 5 and answers 429 when it is used up (MMG-M8)", async () => {
    await POST(request());
    expect(
      mocks.limit.mock.calls.map((c) => [String(c[0]).split(":")[0], c[1]]),
    ).toEqual([
      ["leads-attempt", 20],
      ["leads", 5],
    ]);
    mocks.limit.mockImplementation(async (key: string) =>
      key.startsWith("leads:")
        ? { allowed: false, retryAfterSeconds: 1200 }
        : { allowed: true },
    );
    mocks.insert.mockClear();
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1200");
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
  it("flags the renamed honeypot field and a too-fast submit as spam, stored not discarded (MMG-11)", async () => {
    expect(
      await (await POST(request({ ...fixture, hp_q7: "filled" }))).json(),
    ).toEqual({ ok: true, persisted: true });
    expect(mocks.insert.mock.calls[0][0].status).toBe("spam");
    expect(
      await (await POST(request({ ...fixture, elapsed_ms: 300 }))).json(),
    ).toEqual({ ok: true, persisted: true });
    expect(mocks.insert.mock.calls[1][0].status).toBe("spam");
    // A person's pace, and an older client that sends no time, are not flagged.
    await POST(request({ ...fixture, elapsed_ms: 42_000 }));
    expect(mocks.insert.mock.calls[2][0].status).toBe("new");
    await POST(request());
    expect(mocks.insert.mock.calls[3][0].status).toBe("new");
    expect(mocks.insert).toHaveBeenCalledTimes(4);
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
  it("sends channel Google Ads when the lead has a click id, and no channel key otherwise (OPS-661)", async () => {
    await POST(request({ ...fixture, gclid: "test123" }));
    expect(mocks.sendPointer.mock.calls[0][0].channel).toBe("Google Ads");
    expect(JSON.stringify(mocks.sendPointer.mock.calls[0][0])).not.toContain(
      "test123",
    );
    mocks.sendPointer.mockClear();
    await POST(request());
    expect(mocks.sendPointer).toHaveBeenCalledTimes(1);
    expect(mocks.sendPointer.mock.calls[0][0].channel).toBeUndefined();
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
  it("asks for the staff intake prep note from the submitted fields only, with no name, email or phone (OPS-497)", async () => {
    await POST(
      request({
        ...fixture,
        email: "visitor@example.test",
        incident_date: "2026-11-02",
        description: "Rear-ended on the 134",
      }),
    );
    expect(mocks.prepForLead).toHaveBeenCalledTimes(1);
    const [id, fields] = mocks.prepForLead.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(id).toBe("private-stored-id");
    expect(fields).toEqual({
      incidentDate: "2026-11-02",
      description: "Rear-ended on the 134",
    });
    const sent = JSON.stringify(fields);
    expect(sent).not.toContain("visitor@example.test");
    expect(sent).not.toContain("202-555-0123");
    expect(sent).not.toContain("Test Fixture");
  });
  it("does not wait on the board pointer for the prep note, and makes none for spam or a failed store (OPS-497)", async () => {
    mocks.sendPointer.mockResolvedValue(null);
    await POST(request());
    expect(mocks.prepForLead).toHaveBeenCalledTimes(1);

    mocks.prepForLead.mockClear();
    mocks.sendPointer.mockResolvedValue("page");
    await POST(request({ ...fixture, company: "honeypot" }));
    expect(mocks.prepForLead).not.toHaveBeenCalled();
    mocks.single.mockResolvedValue({
      data: null,
      error: { message: "fixture failure" },
    });
    await POST(request());
    expect(mocks.prepForLead).not.toHaveBeenCalled();
  });
  it("still answers 200 when the prep step fails (OPS-497)", async () => {
    mocks.prepForLead.mockRejectedValue(new Error("crew-ai down"));
    const response = await POST(request());
    expect(response.status).toBe(200);
  });
  it("sends one phone alert per stored enquiry, after the draft, with no visitor details (OPS-495)", async () => {
    await POST(
      request({
        ...fixture,
        email: "visitor@example.test",
        description: "Rear-ended on the 134",
      }),
    );
    await vi.waitFor(() => expect(mocks.notifyDesk).toHaveBeenCalledTimes(1));
    const note = mocks.notifyDesk.mock.calls[0][0];
    expect(note).toMatchObject({
      kind: "lead",
      entity: "leads",
      entityId: "private-stored-id",
      path: "/admin/leads/private-stored-id",
    });
    expect(note.body).toMatch(/^Reply draft ready for your approval\./);
    const sent = JSON.stringify(note);
    expect(sent).not.toMatch(
      /Test Fixture|202-555-0123|visitor@example|Rear-ended/,
    );
    expect(mocks.draftForLead.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.notifyDesk.mock.invocationCallOrder[0],
    );
  });
  it("still alerts the phone when the pointer or the draft fails, without the draft line", async () => {
    mocks.sendPointer.mockResolvedValue(null);
    await POST(request());
    await vi.waitFor(() => expect(mocks.notifyDesk).toHaveBeenCalledTimes(1));
    expect(mocks.notifyDesk.mock.calls[0][0].body).not.toMatch(/draft/i);

    mocks.sendPointer.mockResolvedValue("page");
    mocks.draftForLead.mockRejectedValue(new Error("crew-ai down"));
    await POST(request());
    await vi.waitFor(() => expect(mocks.notifyDesk).toHaveBeenCalledTimes(2));
    expect(mocks.notifyDesk.mock.calls[1][0].body).not.toMatch(/draft/i);
  });
  it("sends no phone alert for spam or a store that failed", async () => {
    await POST(request({ ...fixture, company: "honeypot" }));
    mocks.single.mockResolvedValue({
      data: null,
      error: { message: "fixture failure" },
    });
    await POST(request());
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.notifyDesk).not.toHaveBeenCalled();
  });
  it("sends no phone alert for an enquiry that sorting filed as spam, by a rule or by the AI check", async () => {
    for (const source of ["rules", "model"]) {
      mocks.onNewLead.mockResolvedValueOnce({
        sort: { class: "spam", reasons: ["test_entry"], source, modelState: "ok" },
        note: null,
      });
      await POST(request());
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.draftForLead).toHaveBeenCalledTimes(2);
    expect(mocks.notifyDesk).not.toHaveBeenCalled();
  });
  it("sorts once per enquiry, and alerts for an ordinary or important one", async () => {
    for (const cls of ["simple", "important"]) {
      mocks.onNewLead.mockResolvedValueOnce({
        sort: { class: cls, reasons: [], source: "model", modelState: "ok" },
        note: null,
      });
      await POST(request());
    }
    await vi.waitFor(() => expect(mocks.notifyDesk).toHaveBeenCalledTimes(2));
    expect(mocks.onNewLead).toHaveBeenCalledTimes(2);
  });
  it("alerts all the same when sorting gives no answer, so a person is not missed", async () => {
    vi.useFakeTimers();
    try {
      mocks.onNewLead.mockReturnValue(new Promise(() => {}));
      const response = await POST(request());
      expect(response.status).toBe(200);
      await vi.advanceTimersByTimeAsync(14_000);
      expect(mocks.notifyDesk).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.notifyDesk).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("still emails the firm about an enquiry that sorting filed as spam", async () => {
    mocks.env.LEAD_NOTIFY_EMAIL = "firm@example.test";
    vi.mocked(sendEmail).mockResolvedValue({ ok: true } as never);
    vi.mocked(sendSms).mockResolvedValue({ ok: true } as never);
    mocks.onNewLead.mockResolvedValue({
      sort: { class: "spam", reasons: ["gibberish"], source: "model", modelState: "ok" },
      note: null,
    });
    await POST(request());
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(1));
    expect(mocks.notifyDesk).not.toHaveBeenCalled();
  });
  it("still answers when the pointer send fails", async () => {
    mocks.sendPointer.mockRejectedValue(new Error("binding down"));
    const response = await POST(request());
    expect(response.status).toBe(200);
  });
});

// OPS-347: an enquiry still reaches the firm by email when the database does not answer.
describe("lead email fallback when the store fails (OPS-347)", () => {
  const sendEmailMock = vi.mocked(sendEmail);
  const sendSmsMock = vi.mocked(sendSms);
  let logs: ReturnType<typeof vi.spyOn>[];

  const everyLogLine = () =>
    logs
      .flatMap((spy) => spy.mock.calls)
      .map((args) => args.map((a: unknown) => String(a)).join(" "))
      .join("\n");

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.env.LEAD_NOTIFY_EMAIL = "firm@example.test";
    mocks.configured.mockReturnValue(true);
    mocks.limit.mockResolvedValue({ allowed: true });
    mocks.turnstile.mockResolvedValue({ ok: true });
    mocks.single.mockResolvedValue({
      data: null,
      error: { message: "fixture failure" },
    });
    mocks.insert.mockReturnValue({
      select: () => ({ maybeSingle: mocks.single }),
    });
    mocks.audit.mockResolvedValue({ error: null });
    mocks.from.mockImplementation((table: string) => ({
      insert: table === "leads" ? mocks.insert : mocks.audit,
    }));
    sendEmailMock.mockResolvedValue({ ok: true, id: "email-1" });
    sendSmsMock.mockResolvedValue({ ok: true });
    logs = [
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
    ];
    delete process.env.LEADS_FORCE_INSERT_FAIL;
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.LEADS_FORCE_INSERT_FAIL;
    vi.restoreAllMocks();
  });

  it("emails the firm a NOT STORED message when the insert fails, and says received", async () => {
    const response = await POST(
      request({
        ...fixture,
        email: "visitor@example.test",
        description: "Rear-ended on the 134",
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, persisted: false });
    // OPS-372 and OPS-347 together: the refused store is still counted for health
    // (failedStores24h) when the NOT STORED email leaves, and no pointer is sent.
    expect(mocks.recordEvent).toHaveBeenCalledWith(
      "not-stored",
      expect.stringMatching(/^ns-/),
    );
    expect(mocks.sendPointer).not.toHaveBeenCalled();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const mail = sendEmailMock.mock.calls[0][0];
    expect(mail.to).toBe("firm@example.test");
    expect(mail.subject).toBe(
      "NOT STORED, enter by hand: New lead: Test Fixture",
    );
    expect(mail.replyTo).toBe("visitor@example.test");
    expect(mail.html).toContain("exists only in this email");
    expect(mail.html).toContain("Enter it in the admin when the site is back.");
    expect(mail.html).toContain("+12025550123");
    expect(mail.html).toContain("Rear-ended on the 134");
    // The consent record: text, time and IP.
    expect(mail.html).toContain("Consent text");
    expect(mail.html).toContain("Consent time");
    expect(mail.html).toMatch(/Consent time<\/td><td>\d{4}-\d{2}-\d{2}T/);
    expect(mail.html).toMatch(/IP<\/td><td>unknown<\/td>/);
    // No admin link: the lead is not in the admin.
    expect(mail.html).not.toContain("/admin/leads/");
    // The SMS goes with it, as on the stored path.
    expect(sendSmsMock).toHaveBeenCalledTimes(1);
    expect(sendSmsMock.mock.calls[0][0].body).toContain("NOT STORED");
    // Nothing else was stored anywhere.
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("puts the ad click and landing page in the NOT STORED email (OPS-666)", async () => {
    const response = await POST(
      request({
        ...fixture,
        utm_source: "google",
        utm_medium: "cpc",
        utm_campaign: "central-valley",
        gclid: "TESTCLICKID123",
        landing_url:
          "https://www.example.test/practice-areas/car-accidents?gclid=TESTCLICKID123",
      }),
    );
    expect(response.status).toBe(200);
    const mail = sendEmailMock.mock.calls[0][0];
    expect(mail.html).toMatch(/Google click id<\/td><td>TESTCLICKID123</);
    expect(mail.html).toMatch(/Campaign<\/td><td>central-valley</);
    // The page, without its query string.
    expect(mail.html).toMatch(
      /Landing page<\/td><td>https:\/\/www\.example\.test\/practice-areas\/car-accidents</,
    );
  });

  it("leaves the click id out of the NOT STORED email under Global Privacy Control", async () => {
    const req = new NextRequest("https://example.test/api/leads", {
      method: "POST",
      headers: { "content-type": "application/json", "sec-gpc": "1" },
      body: JSON.stringify({
        ...fixture,
        utm_source: "google",
        gclid: "TESTCLICKID123",
      }),
    });
    const response = await POST(req);
    expect(response.status).toBe(200);
    const mail = sendEmailMock.mock.calls[0][0];
    expect(mail.html).not.toContain("TESTCLICKID123");
    expect(mail.html).toMatch(/Source<\/td><td>google</);
  });

  it("answers in about 5 seconds when the database hangs, with the same email", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.single.mockReturnValue(new Promise(() => {}));
    let settled = false;
    const pending = POST(request()).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    expect(sendEmailMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, persisted: false });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0].subject).toMatch(
      /^NOT STORED, enter by hand/,
    );
    expect(sendSmsMock).toHaveBeenCalledTimes(1);
  });

  it("falls back when a lookup hangs or the client throws", async () => {
    mocks.from.mockImplementation(() => {
      throw new Error("fixture: database client unavailable");
    });
    const response = await POST(
      request({ ...fixture, practice_area: "car-accidents" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, persisted: false });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("answers 500 as before when the fallback email fails too", async () => {
    sendEmailMock.mockResolvedValue({ ok: false, error: "fixture" });
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "db-insert-failed",
    });
    expect(sendSmsMock).not.toHaveBeenCalled();
    sendEmailMock.mockRejectedValue(new Error("fixture"));
    expect((await POST(request())).status).toBe(500);
  });

  it("answers 500 when the fallback email does not answer in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    sendEmailMock.mockReturnValue(new Promise(() => {}));
    const pending = POST(request());
    await vi.advanceTimersByTimeAsync(5000 + 8000);
    const response = await pending;
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: "db-insert-failed",
    });
  });

  it("sends nothing for a spam lead, and for a site with no notify address", async () => {
    expect(
      (await POST(request({ ...fixture, company: "honeypot" }))).status,
    ).toBe(500);
    expect(sendEmailMock).not.toHaveBeenCalled();
    delete mocks.env.LEAD_NOTIFY_EMAIL;
    expect((await POST(request())).status).toBe(500);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("still refuses on the rate limit, validation and the verification check first", async () => {
    mocks.limit.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    expect((await POST(request())).status).toBe(429);
    mocks.limit.mockResolvedValue({ allowed: true });
    expect((await POST(request({ ...fixture, phone: "12" }))).status).toBe(400);
    mocks.turnstile.mockResolvedValue({
      ok: false,
      reason: "invalid-input-response",
    });
    expect((await POST(request())).status).toBe(400);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("keeps the stored path as it was: one normal email with the admin link after a good insert", async () => {
    mocks.single.mockResolvedValue({
      data: { id: "stored-id-1" },
      error: null,
    });
    const response = await POST(request());
    expect(await response.json()).toEqual({ ok: true, persisted: true });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const mail = sendEmailMock.mock.calls[0][0];
    expect(mail.subject).toBe("New lead: Test Fixture");
    expect(mail.html).toContain("/admin/leads/stored-id-1");
    expect(mail.html).not.toContain("NOT STORED");
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });

  it("writes one fixed log line for the fallback and no name, contact or text of the lead", async () => {
    await POST(
      request({
        ...fixture,
        email: "visitor@example.test",
        description: "Private details of the crash",
      }),
    );
    const text = everyLogLine();
    expect(text).toContain("[leads] insert failed, sent by email only");
    for (const secret of [
      "Test Fixture",
      "202-555-0123",
      "visitor@example.test",
      "Private details",
      "private-stored-id",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("the staging switch fails the insert on purpose on staging only, without touching the database", async () => {
    process.env.LEADS_FORCE_INSERT_FAIL = "1";
    mocks.single.mockResolvedValue({
      data: { id: "would-be-stored" },
      error: null,
    });

    mocks.site.url = "https://staging.mmg-lawfirm.com";
    const staged = await POST(request());
    expect(await staged.json()).toEqual({ ok: true, persisted: false });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0].subject).toMatch(/^NOT STORED/);

    // Production ignores the variable even when it is set.
    vi.clearAllMocks();
    sendEmailMock.mockResolvedValue({ ok: true });
    mocks.site.url = "https://www.mmg-lawfirm.com";
    const live = await POST(request());
    expect(await live.json()).toEqual({ ok: true, persisted: true });
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0].subject).toBe(
      "New lead: Test Fixture",
    );
  });
});
