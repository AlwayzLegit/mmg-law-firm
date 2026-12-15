import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  record: vi.fn<(kind: string, id: string) => Promise<boolean>>(
    async () => true,
  ),
  send: vi.fn<(arg: unknown) => Promise<string>>(async () => "page"),
  push: vi.fn<(note: unknown) => Promise<string>>(async () => "sent"),
}));
vi.mock("@/lib/after-response", () => ({
  runAfterResponse: (_label: string, task: () => Promise<unknown>) => {
    void task();
  },
}));
vi.mock("./lead-events", () => ({ recordLeadEvent: mocks.record }));
vi.mock("./pointer", () => ({ sendPointer: mocks.send }));
vi.mock("@/lib/push/site", () => ({ notifyDesk: mocks.push }));

import { isCarrierKeyword, keepUnknownText } from "./unknown-text";

type Result = { data: { id: string } | null; error: unknown };

function client(leadInsert: Result) {
  const inserts: { table: string; row: Record<string, unknown> }[] = [];
  const from = vi.fn((table: string) => ({
    insert: (row: Record<string, unknown>) => {
      inserts.push({ table, row });
      return {
        select: () => ({ maybeSingle: async () => leadInsert }),
        then: (res: (v: unknown) => unknown) => res({ error: null }),
      };
    },
  }));
  return { supabase: { from } as never, inserts };
}

const TEXT = {
  from: "+18185550100",
  body: "I was hit last night, please call",
  messageSid: "SM1",
};

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("isCarrierKeyword", () => {
  it("is true for STOP/HELP and friends, ignoring case and spaces; false for a real message", () => {
    for (const w of ["STOP", " stop ", "Help", "unsubscribe", "yes", "No"]) {
      expect(isCarrierKeyword(w), w).toBe(true);
    }
    for (const w of ["stop calling me about my case", "I need help", ""]) {
      expect(isCarrierKeyword(w), w).toBe(false);
    }
  });
});

describe("keepUnknownText", () => {
  it("stores the text as a lead and a message, then sends one Text pointer holding neither number nor text", async () => {
    const { supabase, inserts } = client({
      data: { id: "lead-1" },
      error: null,
    });
    await keepUnknownText(supabase, TEXT);
    expect(inserts.map((i) => i.table)).toEqual(["leads", "lead_messages"]);
    expect(inserts[0]!.row).toMatchObject({ phone: TEXT.from, status: "new" });
    expect(inserts[1]!.row).toMatchObject({
      lead_id: "lead-1",
      channel: "sms",
      direction: "inbound",
    });
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const arg = mocks.send.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg).toMatchObject({
      subjectId: "lead-1",
      source: "Text",
      adminPath: "/admin/leads/lead-1",
    });
    expect(JSON.stringify(arg)).not.toContain("8185550100");
    expect(JSON.stringify(arg)).not.toContain("hit last night");
    expect(mocks.record).not.toHaveBeenCalled();
    // OPS-495: one phone alert, with neither number nor text
    expect(mocks.push).toHaveBeenCalledTimes(1);
    const note = JSON.stringify(mocks.push.mock.calls[0]![0]);
    expect(note).toContain("/admin/leads/lead-1");
    expect(note).not.toContain("8185550100");
    expect(note).not.toContain("hit last night");
  });

  it("counts the text as not stored, and sends no pointer, when the insert fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { supabase } = client({ data: null, error: { message: "db down" } });
    await keepUnknownText(supabase, TEXT);
    expect(mocks.record).toHaveBeenCalledWith(
      "not-stored",
      expect.stringMatching(/^ns-/),
    );
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("does not guess when the lookup failed: counts not stored, inserts nothing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { supabase, inserts } = client({ data: { id: "x" }, error: null });
    await keepUnknownText(supabase, { ...TEXT, lookupFailed: true });
    expect(inserts).toHaveLength(0);
    expect(mocks.record).toHaveBeenCalledWith(
      "not-stored",
      expect.stringMatching(/^ns-/),
    );
  });

  it("never throws and logs neither the number nor the text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const supabase = {
      from: () => {
        throw new Error("caller +18185550100 said I was hit");
      },
    } as never;
    await expect(keepUnknownText(supabase, TEXT)).resolves.toBeUndefined();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/8185550100|was hit/);
  });
});
