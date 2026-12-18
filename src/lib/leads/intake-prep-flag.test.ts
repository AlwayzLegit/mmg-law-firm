import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// OPS-497: the flag LEAD_INTAKE_PREP is "1" in the staging vars only. With it off, the lead route
// makes no model call and stores nothing.

const mocks = vi.hoisted(() => ({
  flag: undefined as string | undefined,
  chat: vi.fn(),
  put: vi.fn(),
  get: vi.fn(),
}));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: mocks.flag === undefined ? {} : { LEAD_INTAKE_PREP: mocks.flag },
  }),
}));
vi.mock("./drafts", () => ({
  realDraftDeps: async () => ({
    binding: { chat: mocks.chat },
    bucket: { put: mocks.put, get: mocks.get },
    leads: { binding: null },
  }),
}));

import { prepEnabled, prepForLead } from "./intake-prep-store";

const LEAD = "11111111-1111-4111-8111-111111111111";

function answer() {
  const lines = [
    {
      t: "tool",
      name: "intake_prep",
      input: { likely_area: "unclear", dates: [] },
    },
    { t: "end" },
  ];
  return {
    ok: true as const,
    stream: new Response(lines.map((l) => JSON.stringify(l)).join("\n")).body,
  };
}

describe("the LEAD_INTAKE_PREP flag", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.flag = undefined;
    delete process.env.LEAD_INTAKE_PREP;
    mocks.get.mockResolvedValue(null);
    mocks.put.mockResolvedValue(undefined);
    mocks.chat.mockImplementation(async () => answer());
  });
  afterEach(() => {
    delete process.env.LEAD_INTAKE_PREP;
  });

  it("is off when unset or not 1 (production), and makes no prep call", async () => {
    for (const v of [undefined, "0", "true", ""]) {
      mocks.flag = v;
      expect(await prepEnabled()).toBe(false);
      expect(
        await prepForLead(LEAD, { description: "Hit on 2026-11-02" }),
      ).toEqual({
        ok: false,
        reason: "off",
      });
    }
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.put).not.toHaveBeenCalled();
  });

  it("is on when the Worker var or the process variable is 1", async () => {
    mocks.flag = "1";
    expect(await prepEnabled()).toBe(true);
    mocks.flag = undefined;
    process.env.LEAD_INTAKE_PREP = "1";
    expect(await prepEnabled()).toBe(true);
  });

  it("asks once with the flag on, and not again for a lead that already has a note", async () => {
    mocks.flag = "1";
    const first = await prepForLead(LEAD, { description: "Hit on 2026-11-02" });
    expect(first.ok).toBe(true);
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect(mocks.put).toHaveBeenCalledTimes(1);

    mocks.get.mockResolvedValue({
      text: async () =>
        JSON.stringify({
          likelyArea: null,
          dates: [],
          createdAt: "2026-12-13T00:00:00Z",
        }),
    });
    expect(
      await prepForLead(LEAD, { description: "Hit on 2026-11-02" }),
    ).toEqual({
      ok: false,
      reason: "already prepared",
    });
    expect(mocks.chat).toHaveBeenCalledTimes(1);
  });
});
