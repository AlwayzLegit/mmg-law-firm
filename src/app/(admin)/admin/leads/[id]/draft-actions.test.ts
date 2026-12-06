import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  markUsed: vi.fn(),
  revalidate: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/auth/require-admin", () => ({
  requireAdmin: mocks.requireAdmin,
}));
vi.mock("@/lib/leads/drafts", () => ({ markOpenDraftUsed: mocks.markUsed }));

import { dismissDraft, applyDraft } from "./draft-actions";

const LEAD_ID = "11111111-1111-4111-8111-111111111111";
const form = (leadId: string = LEAD_ID) => {
  const f = new FormData();
  f.set("leadId", leadId);
  return f;
};

describe("reply draft actions (OPS-379)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({ user: { id: "admin-1" } });
    mocks.markUsed.mockResolvedValue(true);
  });

  it.each([
    ["applyDraft", applyDraft],
    ["dismissDraft", dismissDraft],
  ])(
    "%s refuses without an admin session and touches nothing",
    async (_n, fn) => {
      mocks.requireAdmin.mockRejectedValue(new Error("redirect"));
      await expect(fn(form())).rejects.toThrow("redirect");
      expect(mocks.markUsed).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["applyDraft", applyDraft],
    ["dismissDraft", dismissDraft],
  ])("%s retires the lead's draft and reloads the page", async (_n, fn) => {
    expect(await fn(form())).toEqual({ ok: true });
    expect(mocks.markUsed).toHaveBeenCalledWith(LEAD_ID);
    expect(mocks.revalidate).toHaveBeenCalledWith(`/admin/leads/${LEAD_ID}`);
  });

  it("refuses an id that is not a uuid and says so when no open draft is left", async () => {
    expect(await applyDraft(form("../../x"))).toEqual({
      ok: false,
      error: "Invalid lead",
    });
    expect(mocks.markUsed).not.toHaveBeenCalled();
    mocks.markUsed.mockResolvedValue(false);
    expect(await dismissDraft(form())).toEqual({
      ok: false,
      error: "No open draft",
    });
  });
});
