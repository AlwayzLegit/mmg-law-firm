import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  email: vi.fn(),
  sms: vi.fn(),
  insert: vi.fn(),
  push: vi.fn(async () => "sent"),
}));
vi.mock("@/lib/env", () => ({
  env: {
    LEAD_NOTIFY_EMAIL: "desk@example.test",
    NEXT_PUBLIC_SITE_URL: "https://www.mmg-lawfirm.com",
  },
}));
vi.mock("@/lib/email/resend", () => ({ sendEmail: mocks.email }));
vi.mock("@/lib/sms/twilio", () => ({ sendSms: mocks.sms }));
vi.mock("@/lib/push/site", () => ({ notifyDesk: mocks.push }));
import { notifyReplayed, renderReplayEmail } from "./replay-notify";
import type { InsertedLead, ReplayDb } from "./replay-held";

function lead(over: Partial<InsertedLead> = {}): InsertedLead {
  return {
    id: "lead-1",
    receivedAt: "2026-11-28T18:30:00.000Z",
    reason: "db-insert-failed",
    isSpam: false,
    ip: "203.0.113.9",
    data: {
      full_name: "Test <b>Person</b>",
      phone: "+12025550123",
      email: "test.person@example.test",
      preferred_contact: "phone",
      has_attorney: false,
      consent_contact: true,
      turnstileToken: "held-replay",
    },
    ...over,
  } as InsertedLead;
}

const db = { from: () => ({ insert: mocks.insert }) } as unknown as ReplayDb;

describe("replay notification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.email.mockResolvedValue({ ok: true });
    mocks.sms.mockResolvedValue({ ok: true });
    mocks.insert.mockResolvedValue({ error: null });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("says the enquiry was held, with the Pacific time, and escapes the lead's text", () => {
    const { subject, html } = renderReplayEmail(lead());
    expect(subject).toBe(
      "New lead (held, received Nov 28, 2026, 10:30 AM): Test <b>Person</b>",
    );
    expect(html).toContain(
      "Held while the database was down; received at Nov 28, 2026, 10:30 AM Pacific.",
    );
    expect(html).toContain("Test &lt;b&gt;Person&lt;/b&gt;");
    expect(html).not.toContain("<b>Person</b>");
    expect(html).not.toContain("CAPTCHA");
    expect(html).toContain("/admin/leads/lead-1");
  });

  it("adds the CAPTCHA line for an app-timeout record", () => {
    expect(renderReplayEmail(lead({ reason: "app-timeout" })).html).toContain(
      "The CAPTCHA could not be checked for this enquiry.",
    );
  });

  it.each(["app-error", "app-unreachable"] as const)(
    "adds the CAPTCHA line for a %s record (MMG-10)",
    (reason) => {
      expect(renderReplayEmail(lead({ reason })).html).toContain(
        "The CAPTCHA could not be checked for this enquiry.",
      );
    },
  );

  it("writes the audit row create_replayed and sends the email and text", async () => {
    await notifyReplayed(db, [lead()]);
    expect(mocks.insert).toHaveBeenCalledWith({
      entity: "leads",
      entity_id: "lead-1",
      action: "create_replayed",
      ip: "203.0.113.9",
    });
    expect(mocks.email).toHaveBeenCalledTimes(1);
    expect(mocks.sms).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenCalledTimes(1);
    const note = JSON.stringify(mocks.push.mock.calls[0]);
    expect(note).toContain("/admin/leads/lead-1");
    expect(note).not.toMatch(/Person|2025550123|example\.test/);
  });

  it("audits a spam lead but never notifies", async () => {
    await notifyReplayed(db, [lead({ isSpam: true })]);
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.email).not.toHaveBeenCalled();
    expect(mocks.sms).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("never throws and logs no lead field when sending fails", async () => {
    mocks.email.mockRejectedValue(new Error("Test Person smtp down"));
    mocks.sms.mockResolvedValue({ ok: false, reason: "boom" });
    mocks.insert.mockRejectedValue(new Error("db down"));
    await expect(notifyReplayed(db, [lead()])).resolves.toBeUndefined();
    const logged = JSON.stringify([
      ...vi.mocked(console.error).mock.calls,
      ...vi.mocked(console.warn).mock.calls,
    ]);
    expect(logged).not.toContain("Test");
    expect(logged).not.toContain("+12025550123");
    expect(logged).toContain("lead-1");
  });
});
