import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  anonymize: vi.fn(),
  deleteDraft: vi.fn(),
  deletePrep: vi.fn(),
  scrub: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
  supabase: { from: vi.fn() },
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/auth/require-admin", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/leads/drafts", () => ({ deleteStoredDraft: mocks.deleteDraft }));
vi.mock("@/lib/leads/intake-prep-store", () => ({
  deleteStoredPrep: mocks.deletePrep,
}));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => mocks.supabase,
}));
vi.mock("@/lib/leads/anonymize", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/leads/anonymize")>()),
  anonymizeLeadWith: mocks.anonymize,
}));

vi.mock("@/lib/leads/replies/site", () => ({ scrubLeadReplyData: mocks.scrub }));

import { deleteLeadPersonalData } from "./privacy-actions";

const LEAD_ID = "11111111-1111-4111-8111-111111111111";
const form = (confirm = "DELETE", leadId = LEAD_ID) => {
  const f = new FormData();
  f.set("leadId", leadId);
  f.set("confirm", confirm);
  return f;
};

// Audit MMG-M19: owner only, typed confirmation, audit row with field names only.
describe("deleteLeadPersonalData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({
      user: { id: "owner-1" },
      profile: { role: "owner" },
    });
    mocks.anonymize.mockResolvedValue({ ok: true, leads: 1 });
    mocks.deleteDraft.mockResolvedValue(true);
    mocks.deletePrep.mockResolvedValue(true);
    mocks.scrub.mockResolvedValue({ ok: true, held: 2, state: "done" });
  });

  it("refuses staff and intake admins and touches nothing", async () => {
    for (const role of ["staff", "intake"]) {
      mocks.requireAdmin.mockResolvedValue({ user: { id: "a" }, profile: { role } });
      expect(await deleteLeadPersonalData(form())).toEqual({
        ok: false,
        error: "Only an owner can delete personal data.",
      });
    }
    expect(mocks.anonymize).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("needs the typed word and a real lead id", async () => {
    expect((await deleteLeadPersonalData(form("delete"))).ok).toBe(false);
    expect((await deleteLeadPersonalData(form("DELETE", "../x"))).ok).toBe(false);
    expect(mocks.anonymize).not.toHaveBeenCalled();
  });

  it("blanks the lead, deletes its draft and audits field names, not values", async () => {
    expect(await deleteLeadPersonalData(form())).toEqual({ ok: true });
    expect(mocks.anonymize).toHaveBeenCalledWith(mocks.supabase, LEAD_ID);
    expect(mocks.deleteDraft).toHaveBeenCalledWith(LEAD_ID);
    // OPS-497: the intake prep note quotes what the person wrote, so it goes too.
    expect(mocks.deletePrep).toHaveBeenCalledWith(LEAD_ID);
    const entry = mocks.audit.mock.calls[0][0];
    expect(entry).toMatchObject({
      actor_id: "owner-1",
      entity: "leads",
      entity_id: LEAD_ID,
      action: "personal_data_deleted",
      diff: { leads: 1, draft_deleted: true, prep_deleted: true },
    });
    expect(entry.diff.fields).toContain("full_name");
    expect(mocks.revalidate).toHaveBeenCalledWith(`/admin/leads/${LEAD_ID}`);
  });

  it("tells the owner when the saved draft could not be removed, so they can try again", async () => {
    mocks.deleteDraft.mockResolvedValue(false);
    const res = await deleteLeadPersonalData(form());
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toContain("draft could not be removed");
    expect(mocks.audit.mock.calls[0][0].diff).toMatchObject({ draft_deleted: false });
  });

  it("tells the owner when the saved intake prep note could not be removed (OPS-497)", async () => {
    mocks.deletePrep.mockResolvedValue(false);
    const res = await deleteLeadPersonalData(form());
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toContain("intake prep note could not be removed");
    expect(mocks.audit.mock.calls[0][0].diff).toMatchObject({ prep_deleted: false });
  });

  it("reports a failed update and writes no audit row", async () => {
    mocks.anonymize.mockResolvedValue({ ok: false, error: "leads: refused" });
    expect(await deleteLeadPersonalData(form())).toEqual({
      ok: false,
      error: "leads: refused",
    });
    expect(mocks.deleteDraft).not.toHaveBeenCalled();
    expect(mocks.deletePrep).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("blanks held mail and sorting data before the enquiry itself, and records the count", async () => {
    expect(await deleteLeadPersonalData(form())).toMatchObject({ ok: true });
    expect(mocks.scrub).toHaveBeenCalledExactlyOnceWith(LEAD_ID, "owner-1");
    expect(mocks.scrub.mock.invocationCallOrder[0]).toBeLessThan(mocks.anonymize.mock.invocationCallOrder[0]);
    expect(mocks.audit.mock.calls[0][0].diff).toMatchObject({ held_mail_blanked: 2 });
  });

  it("when held mail cannot be blanked, nothing else is and the owner is told", async () => {
    mocks.scrub.mockResolvedValue({ ok: false, error: "The held mail and sorting data could not be deleted." });
    expect(await deleteLeadPersonalData(form())).toEqual({ ok: false, error: "The held mail and sorting data could not be deleted." });
    expect(mocks.anonymize).not.toHaveBeenCalled();
    expect(mocks.deleteDraft).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("a caller who is not an owner never reaches the held mail step", async () => {
    mocks.requireAdmin.mockResolvedValue({ user: { id: "a" }, profile: { role: "staff" } });
    expect((await deleteLeadPersonalData(form())).ok).toBe(false);
    expect(mocks.scrub).not.toHaveBeenCalled();
  });
});
