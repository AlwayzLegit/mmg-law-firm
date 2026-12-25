import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  maybeSingle: vi.fn(),
  insert: vi.fn(),
  sendSms: vi.fn(),
  sendEmail: vi.fn(),
  audit: vi.fn(),
  record: vi.fn(),
  block: vi.fn(),
  settle: vi.fn(),
  bucket: { marker: "bucket" },
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/require-admin", () => ({
  requireAdmin: mocks.requireAdmin,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/leads/draft-decision", () => ({
  recordDraftSentWith: mocks.record,
}));
vi.mock("@/lib/leads/drafts", () => ({
  realDraftBucket: async () => mocks.bucket,
}));
vi.mock("@/lib/sms/twilio", () => ({ sendSms: mocks.sendSms }));
vi.mock("@/lib/email/resend", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => ({
    from: (table: string) =>
      table === "leads"
        ? {
            select: () => ({
              eq: () => ({ maybeSingle: mocks.maybeSingle }),
            }),
          }
        : { insert: mocks.insert },
  }),
}));

vi.mock("@/lib/leads/replies/site", () => ({
  approvalBlock: mocks.block,
  settleApproval: mocks.settle,
  clientMailHeaders: async () => ({ replyTo: "intake@mmg-lawfirm.com" }),
}));
vi.mock("@/lib/leads/replies/runtime", () => ({
  recipientVerdict: async () => ({ allowed: true }),
}));

import { sendLeadMessage } from "./message-actions";

const LEAD_ID = "11111111-1111-4111-8111-111111111111";

function form(channel: "sms" | "email") {
  const f = new FormData();
  f.set("leadId", LEAD_ID);
  f.set("channel", channel);
  f.set("body", "Hello from the firm");
  return f;
}

describe("sendLeadMessage consent guard (OPS-410)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "intake" } });
    mocks.block.mockResolvedValue(null);
    mocks.insert.mockResolvedValue({ error: null });
    mocks.sendSms.mockResolvedValue({ ok: true, sid: "SM1" });
    mocks.sendEmail.mockResolvedValue({ ok: true, id: "em1" });
  });

  it("refuses a text to a lead who did not agree to texts, and records nothing", async () => {
    mocks.maybeSingle.mockResolvedValue({
      data: {
        id: LEAD_ID,
        full_name: "A",
        phone: "+12025550123",
        email: "a@example.test",
        consent_contact: false,
      },
      error: null,
    });
    const r = await sendLeadMessage(form("sms"));
    expect(r).toEqual({
      ok: false,
      error: "This lead did not agree to texts. Call or email instead.",
    });
    expect(mocks.sendSms).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("sends a text to a lead who agreed", async () => {
    mocks.maybeSingle.mockResolvedValue({
      data: {
        id: LEAD_ID,
        full_name: "A",
        phone: "+12025550123",
        email: null,
        consent_contact: true,
      },
      error: null,
    });
    const r = await sendLeadMessage(form("sms"));
    expect(r).toEqual({ ok: true });
    expect(mocks.sendSms).toHaveBeenCalledTimes(1);
  });

  it("leaves email unchanged for a lead without text consent", async () => {
    mocks.maybeSingle.mockResolvedValue({
      data: {
        id: LEAD_ID,
        full_name: "A",
        phone: "+12025550123",
        email: "a@example.test",
        consent_contact: false,
      },
      error: null,
    });
    const r = await sendLeadMessage(form("email"));
    expect(r).toEqual({ ok: true });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendSms).not.toHaveBeenCalled();
  });
});

describe("sendLeadMessage from a reply draft (OPS-496)", () => {
  const lead = {
    id: LEAD_ID,
    full_name: "A",
    phone: null,
    email: "a@example.test",
    consent_contact: false,
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "intake" } });
    mocks.block.mockResolvedValue(null);
    mocks.insert.mockResolvedValue({ error: null });
    mocks.sendEmail.mockResolvedValue({ ok: true, id: "em1" });
    mocks.maybeSingle.mockResolvedValue({ data: lead, error: null });
    mocks.record.mockResolvedValue(true);
  });

  it("retires the draft after a successful send when fromDraft is 1, with the text that went out", async () => {
    const f = form("email");
    f.set("fromDraft", "1");
    expect(await sendLeadMessage(f)).toEqual({ ok: true });
    expect(mocks.record).toHaveBeenCalledTimes(1);
    const [deps, input] = mocks.record.mock.calls[0] as [
      { bucket: unknown; audit: (e: unknown) => void },
      Record<string, unknown>,
    ];
    expect(deps.bucket).toBe(mocks.bucket);
    expect(input).toEqual({
      leadId: LEAD_ID,
      actorId: "admin-1",
      sentBody: "Hello from the firm",
    });
    deps.audit({
      action: "reply_draft_sent",
      diff: { outcome: "sent-edited", edited: true },
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_id: "admin-1",
        entity_id: LEAD_ID,
        action: "reply_draft_sent",
      }),
    );
  });

  it("leaves the draft alone when the send fails or when fromDraft is not set", async () => {
    mocks.sendEmail.mockResolvedValue({ ok: false, error: "down" });
    const failed = form("email");
    failed.set("fromDraft", "1");
    expect((await sendLeadMessage(failed)).ok).toBe(false);
    expect(mocks.record).not.toHaveBeenCalled();

    mocks.sendEmail.mockResolvedValue({ ok: true, id: "em2" });
    expect(await sendLeadMessage(form("email"))).toEqual({ ok: true });
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("an enquiry waiting for approval: a refused role sends nothing; a send by an approver settles the wait", async () => {
    mocks.block.mockResolvedValue("This enquiry needs approval.");
    expect(await sendLeadMessage(form("email"))).toEqual({ ok: false, error: "This enquiry needs approval." });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();

    mocks.block.mockResolvedValue(null);
    expect(await sendLeadMessage(form("email"))).toEqual({ ok: true });
    expect(mocks.settle).toHaveBeenCalledWith(LEAD_ID, "sent", "admin-1");
  });
});
