import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  revalidate: vi.fn(),
  decide: vi.fn(),
  block: vi.fn(),
  settle: vi.fn(),
  deliver: vi.fn(),
  audit: vi.fn(),
  bucket: { marker: "bucket" },
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/auth/require-admin", () => ({
  requireAdmin: mocks.requireAdmin,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/leads/deliver-message", () => ({
  deliverLeadMessage: mocks.deliver,
}));
vi.mock("@/lib/leads/drafts", () => ({
  realDraftBucket: async () => mocks.bucket,
}));
vi.mock("@/lib/leads/draft-decision", () => ({
  decideDraftWith: mocks.decide,
}));

vi.mock("@/lib/leads/replies/site", () => ({
  approvalBlock: mocks.block,
  settleApproval: mocks.settle,
}));

import { dropDraft, sendDraft } from "./draft-actions";

const LEAD_ID = "11111111-1111-4111-8111-111111111111";
const form = (leadId: string = LEAD_ID) => {
  const f = new FormData();
  f.set("leadId", leadId);
  return f;
};

describe("reply draft actions (OPS-496)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "intake" } });
    mocks.block.mockResolvedValue(null);
    mocks.decide.mockResolvedValue({ ok: true, outcome: "sent" });
  });

  it.each([
    ["sendDraft", sendDraft],
    ["dropDraft", dropDraft],
  ])(
    "%s refuses without an admin session and decides nothing",
    async (_n, fn) => {
      mocks.requireAdmin.mockRejectedValue(new Error("redirect"));
      await expect(fn(form())).rejects.toThrow("redirect");
      expect(mocks.decide).not.toHaveBeenCalled();
    },
  );

  it("sendDraft asks for the send decision for the signed-in admin and reloads the page", async () => {
    expect(await sendDraft(form())).toEqual({ ok: true });
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    const [deps, input] = mocks.decide.mock.calls[0] as [
      {
        bucket: unknown;
        send: (id: string, body: string) => Promise<unknown>;
        audit: (e: unknown) => void;
      },
      Record<string, unknown>,
    ];
    expect(input).toEqual({
      leadId: LEAD_ID,
      actorId: "admin-1",
      action: "send",
    });
    expect(deps.bucket).toBe(mocks.bucket);
    expect(mocks.revalidate).toHaveBeenCalledWith(`/admin/leads/${LEAD_ID}`);
  });

  it("the sender goes through the one delivery path by email, as the admin", async () => {
    mocks.deliver.mockResolvedValue({ ok: true });
    await sendDraft(form());
    const [deps] = mocks.decide.mock.calls[0] as [
      { send: (id: string, body: string) => Promise<unknown> },
    ];
    await deps.send(LEAD_ID, "the text");
    expect(mocks.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "admin-1",
        leadId: LEAD_ID,
        channel: "email",
        body: "the text",
      }),
    );
  });

  it("the audit entry names the admin and the lead and carries no text", async () => {
    await sendDraft(form());
    const [deps] = mocks.decide.mock.calls[0] as [
      { audit: (e: unknown) => void },
    ];
    deps.audit({
      action: "reply_draft_sent",
      diff: { outcome: "sent", edited: false },
    });
    expect(mocks.audit).toHaveBeenCalledWith({
      actor_id: "admin-1",
      entity: "leads",
      entity_id: LEAD_ID,
      action: "reply_draft_sent",
      diff: { outcome: "sent", edited: false },
    });
  });

  it("dropDraft asks for the drop decision", async () => {
    mocks.decide.mockResolvedValue({ ok: true, outcome: "dropped" });
    expect(await dropDraft(form())).toEqual({ ok: true });
    expect(mocks.decide.mock.calls[0][1]).toEqual({
      leadId: LEAD_ID,
      actorId: "admin-1",
      action: "dropped",
    });
  });

  it("refuses an id that is not a uuid, and passes on a refusal such as no open draft", async () => {
    expect(await sendDraft(form("../../x"))).toEqual({
      ok: false,
      error: "Invalid lead",
    });
    expect(mocks.decide).not.toHaveBeenCalled();
    mocks.decide.mockResolvedValue({ ok: false, error: "No open draft" });
    expect(await dropDraft(form())).toEqual({
      ok: false,
      error: "No open draft",
    });
  });

  it("an enquiry waiting for approval: a refused role decides nothing; an approver settles the wait", async () => {
    mocks.block.mockResolvedValue("This enquiry needs approval.");
    expect(await sendDraft(form())).toEqual({ ok: false, error: "This enquiry needs approval." });
    expect(await dropDraft(form())).toEqual({ ok: false, error: "This enquiry needs approval." });
    expect(mocks.block).toHaveBeenCalledWith(LEAD_ID, "intake");
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();

    mocks.block.mockResolvedValue(null);
    expect(await sendDraft(form())).toEqual({ ok: true });
    expect(mocks.settle).toHaveBeenCalledWith(LEAD_ID, "sent", "admin-1");
    mocks.decide.mockResolvedValue({ ok: true, outcome: "dropped" });
    await dropDraft(form());
    expect(mocks.settle).toHaveBeenLastCalledWith(LEAD_ID, "dropped", "admin-1");
  });
});
