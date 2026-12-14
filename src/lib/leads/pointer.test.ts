import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("not in a request");
  },
}));

import {
  buildLeadInput,
  cleanKind,
  markDraftReadyWith,
  markFirstReplyWith,
  sendPointerWith,
  type LeadsBinding,
  type PointerArgs,
  type PointerDeps,
} from "./pointer";

const AT = new Date("2026-11-29T15:00:00.000Z");
const ARGS: PointerArgs = {
  subjectId: "11111111-2222-3333-4444-555555555555",
  source: "Form",
  kind: "case evaluation",
  receivedAt: AT,
  adminPath: "/admin/leads/11111111-2222-3333-4444-555555555555",
};

function deps(over: Partial<PointerDeps> = {}): PointerDeps {
  return {
    binding: {
      createLead: vi.fn(async () => ({ ok: true as const, pageId: "page-1" })),
      updateLead: vi.fn(async () => ({ ok: true as const, pageId: "page-1" })),
    },
    siteBase: "https://www.mmg-lawfirm.com/",
    rehearsal: false,
    record: vi.fn(async () => true),
    ...over,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("buildLeadInput", () => {
  it("holds a source word, a kind, the row id, the admin link and two times, and nothing else", () => {
    const input = buildLeadInput(ARGS, {
      siteBase: "https://www.mmg-lawfirm.com/",
      rehearsal: false,
    });
    expect(Object.keys(input).sort()).toEqual(
      [
        "adminUrl",
        "kind",
        "receivedAt",
        "rehearsal",
        "replyDue",
        "score",
        "siteRef",
        "source",
        "status",
      ].sort(),
    );
    expect(input).toMatchObject({
      source: "Form",
      kind: "case evaluation",
      siteRef: ARGS.subjectId,
      adminUrl: `https://www.mmg-lawfirm.com${ARGS.adminPath}`,
      receivedAt: "2026-11-29T15:00:00.000Z",
      replyDue: "2026-11-29T15:15:00.000Z",
      score: null,
      status: "New",
      rehearsal: false,
    });
  });

  it("adds channel, and only channel, when the enquiry came from an ad (OPS-661)", () => {
    const deps = { siteBase: "https://www.mmg-lawfirm.com/", rehearsal: false };
    const input = buildLeadInput({ ...ARGS, channel: "Google Ads" }, deps);
    expect(Object.keys(input).sort()).toEqual(
      [
        "adminUrl",
        "channel",
        "kind",
        "receivedAt",
        "rehearsal",
        "replyDue",
        "score",
        "siteRef",
        "source",
        "status",
      ].sort(),
    );
    expect(input.channel).toBe("Google Ads");
    expect("channel" in buildLeadInput(ARGS, deps)).toBe(false);
  });

  it("marks a rehearsal, and takes a Not stored status", () => {
    const input = buildLeadInput(
      { ...ARGS, status: "Not stored" },
      { siteBase: "https://x.test", rehearsal: true },
    );
    expect(input.rehearsal).toBe(true);
    expect(input.status).toBe("Not stored");
  });
});

describe("cleanKind", () => {
  it("drops characters outside the list, trims, caps at 80 and never returns empty", () => {
    expect(cleanKind("  case <b>evaluation</b>  ")).toBe("case bevaluation/b");
    expect(cleanKind("a@b.com")).toBe("ab.com");
    expect(cleanKind("x".repeat(200))).toHaveLength(80);
    expect(cleanKind("@@@")).toBe("lead");
  });
});

describe("sendPointerWith", () => {
  it("sends one pointer and returns the page id, with no failure marker", async () => {
    const d = deps();
    expect(await sendPointerWith(d, ARGS)).toBe("page-1");
    expect((d.binding as LeadsBinding).createLead).toHaveBeenCalledTimes(1);
    expect(d.record).not.toHaveBeenCalled();
  });

  it("counts a refusal as pointer-failed and returns null", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps({
      binding: {
        createLead: vi.fn(async () => ({
          ok: false as const,
          reason: "bad key phone",
        })),
        updateLead: vi.fn(),
      },
    });
    expect(await sendPointerWith(d, ARGS)).toBeNull();
    expect(d.record).toHaveBeenCalledWith("pointer-failed", ARGS.subjectId);
  });

  it("counts a throw, and a missing binding, and never throws itself", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const throwing = deps({
      binding: {
        createLead: vi.fn(async () => {
          throw new Error("boom");
        }),
        updateLead: vi.fn(),
      },
    });
    expect(await sendPointerWith(throwing, ARGS)).toBeNull();
    expect(throwing.record).toHaveBeenCalledWith(
      "pointer-failed",
      ARGS.subjectId,
    );
    const none = deps({ binding: null });
    expect(await sendPointerWith(none, ARGS)).toBeNull();
    expect(none.record).toHaveBeenCalledWith("pointer-failed", ARGS.subjectId);
    const badRecord = deps({
      binding: null,
      record: vi.fn(async () => {
        throw new Error("r2");
      }),
    });
    await expect(sendPointerWith(badRecord, ARGS)).resolves.toBeNull();
  });

  it("the log line never holds the lead id or the thrown message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps({
      binding: {
        createLead: vi.fn(async () => {
          throw new Error("caller 8185550100");
        }),
        updateLead: vi.fn(),
      },
    });
    await sendPointerWith(d, ARGS);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("8185550100");
    expect(logged).not.toContain(ARGS.subjectId);
  });
});

describe("markFirstReplyWith", () => {
  it("updates the row by site ref with Replied and the time", async () => {
    const d = deps();
    expect(await markFirstReplyWith(d, ARGS.subjectId, AT)).toBe(true);
    expect((d.binding as LeadsBinding).updateLead).toHaveBeenCalledWith({
      siteRef: ARGS.subjectId,
      status: "Replied",
      firstReplyAt: AT.toISOString(),
    });
  });

  it("returns false, never throws, with no binding or a failing call", async () => {
    expect(await markFirstReplyWith({ binding: null }, "x", AT)).toBe(false);
    const bad = {
      binding: {
        createLead: vi.fn(),
        updateLead: vi.fn(async () => {
          throw new Error("x");
        }),
      },
    };
    expect(await markFirstReplyWith(bad, "x", AT)).toBe(false);
  });
});

describe("markDraftReadyWith (OPS-379)", () => {
  it("moves the row to Draft ready by site ref and sends nothing else", async () => {
    const d = deps();
    expect(await markDraftReadyWith(d, ARGS.subjectId)).toBe(true);
    expect((d.binding as LeadsBinding).updateLead).toHaveBeenCalledWith({
      siteRef: ARGS.subjectId,
      status: "Draft ready",
    });
  });

  it("returns false, never throws, with no binding, a refusal or a failing call", async () => {
    expect(await markDraftReadyWith({ binding: null }, "x")).toBe(false);
    const refused = {
      binding: {
        createLead: vi.fn(),
        updateLead: vi.fn(async () => ({
          ok: false as const,
          reason: "no row",
        })),
      },
    };
    expect(await markDraftReadyWith(refused, "x")).toBe(false);
    const bad = {
      binding: {
        createLead: vi.fn(),
        updateLead: vi.fn(async () => {
          throw new Error("x");
        }),
      },
    };
    expect(await markDraftReadyWith(bad, "x")).toBe(false);
  });
});
