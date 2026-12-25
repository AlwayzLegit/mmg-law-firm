import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// PROOF for the staging rule: the admin's own Send (compose box, reply draft, approval queue all
// end in deliverLeadMessage) never reaches a real enquirer from a site that is not production.
// The guard, the flags and the header wiring are the real ones; only the provider calls, the
// database client and the site address are stand-ins.

const mocks = vi.hoisted(() => ({
  site: { url: "https://staging.mmg-lawfirm.com" },
  lead: {} as Record<string, unknown>,
  insert: vi.fn(),
  sendSms: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => {
    throw new Error("not in a Worker");
  },
}));
vi.mock("@/lib/seo/canonical", () => ({ siteUrl: () => mocks.site.url }));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/after-response", () => ({ runAfterResponse: vi.fn() }));
vi.mock("@/lib/leads/pointer", () => ({ markFirstReply: vi.fn() }));
vi.mock("@/lib/push/site", () => ({ notifyDesk: vi.fn() }));
vi.mock("@/lib/sms/twilio", () => ({ sendSms: mocks.sendSms }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => ({
    from: (table: string) =>
      table === "leads"
        ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: mocks.lead, error: null }) }) }) }
        : { insert: mocks.insert },
  }),
}));

import { FIRM } from "@/lib/constants";
import { STAGING_BLOCKED_MESSAGE } from "@/lib/leads/replies/flags";

import { deliverLeadMessage } from "./deliver-message";

const LEAD_ID = "11111111-1111-4111-8111-111111111111";
const FLAGS = ["LEAD_TEST_RECIPIENTS", "LEAD_INBOX", "LEAD_CLIENT_SENDER", "LEAD_INBOX_SECRET"];
const send = (channel: "sms" | "email") => deliverLeadMessage({ userId: "admin-1", leadId: LEAD_ID, channel, body: "Hello from the firm" });

beforeEach(() => {
  vi.clearAllMocks();
  for (const name of FLAGS) delete process.env[name];
  process.env.LEAD_TEST_RECIPIENTS = "delivered@resend.dev";
  mocks.site.url = "https://staging.mmg-lawfirm.com";
  mocks.lead = { id: LEAD_ID, full_name: "A", phone: "+12025550123", email: "real.person@gmail.com", status: "contacted", consent_contact: true };
  mocks.insert.mockResolvedValue({ error: null });
  mocks.sendSms.mockResolvedValue({ ok: true, sid: "SM1" });
  mocks.sendEmail.mockResolvedValue({ ok: true, id: "em1" });
});
afterEach(() => {
  for (const name of FLAGS) delete process.env[name];
});

describe("staging never emails or texts a real enquirer", () => {
  it("an email to a real address is refused before the provider is called, and logged as failed", async () => {
    expect(await send("email")).toEqual({ ok: false, error: STAGING_BLOCKED_MESSAGE });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", error: STAGING_BLOCKED_MESSAGE, provider_id: null }));
  });

  it("a text to a real number is refused before the provider is called", async () => {
    expect(await send("sms")).toEqual({ ok: false, error: STAGING_BLOCKED_MESSAGE });
    expect(mocks.sendSms).not.toHaveBeenCalled();
    expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  });

  it("with no test list at all, nothing is sent to anyone", async () => {
    delete process.env.LEAD_TEST_RECIPIENTS;
    mocks.lead.email = "delivered@resend.dev";
    expect((await send("email")).ok).toBe(false);
    expect((await send("sms")).ok).toBe(false);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.sendSms).not.toHaveBeenCalled();
  });

  it("the test address is sent to", async () => {
    mocks.lead.email = "delivered@resend.dev";
    expect(await send("email")).toEqual({ ok: true });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail.mock.calls[0][0].to).toBe("delivered@resend.dev");
  });

  it("any host that is not the production site is treated the same", async () => {
    for (const url of ["http://localhost:3000", "https://mmg-law-firm-staging.example.workers.dev", "https://www.mmg-lawfirm.com.example.org"]) {
      mocks.site.url = url;
      expect((await send("email")).ok, url).toBe(false);
    }
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

describe("production, with every switch off, sends as it always did", () => {
  it("to the enquirer, Reply-To the intake address, From left to the system sender", async () => {
    mocks.site.url = "https://www.mmg-lawfirm.com";
    delete process.env.LEAD_TEST_RECIPIENTS;
    expect(await send("email")).toEqual({ ok: true });
    const mail = mocks.sendEmail.mock.calls[0][0];
    expect(mail.to).toBe("real.person@gmail.com");
    expect(mail.replyTo).toBe(FIRM.intakeEmail);
    expect(mail.from).toBeUndefined();
    expect(await send("sms")).toEqual({ ok: true });
    expect(mocks.sendSms).toHaveBeenCalledTimes(1);
  });

  it("LEAD_CLIENT_SENDER on: the client-facing From is the firm's name and the intake address", async () => {
    mocks.site.url = "https://www.mmg-lawfirm.com";
    process.env.LEAD_CLIENT_SENDER = "on";
    await send("email");
    expect(mocks.sendEmail.mock.calls[0][0].from).toBe(`"${FIRM.legalName}" <${FIRM.intakeEmail}>`);
  });
});
