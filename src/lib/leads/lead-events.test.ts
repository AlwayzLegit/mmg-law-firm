import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("not in a request");
  },
}));

import {
  cleanReason,
  countLeadEvents24hWith,
  eventKey,
  LAST_STORED_KEY,
  readLastStoredAtWith,
  readNewestLeadEventWith,
  draftEventKind,
  recordDraftEvent,
  recordLastStoredWith,
  recordLeadEventWith,
  recordLeadEvent,
  type EventBucket,
} from "./lead-events";

const NOW = new Date("2026-11-29T15:00:00.000Z");

function bucket(over: Partial<EventBucket> = {}): EventBucket {
  return {
    put: vi.fn(async () => undefined),
    get: vi.fn(async () => null),
    list: vi.fn(async () => ({ objects: [], truncated: false })),
    ...over,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("recordLeadEventWith", () => {
  it("writes one small object under the kind and the UTC day, holding only kind, id and time", async () => {
    const b = bucket();
    expect(await recordLeadEventWith(b, "not-stored", "ns-abc", NOW)).toBe(
      true,
    );
    const [key, value] = (b.put as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(key).toBe("lead-events/not-stored/2026-11-29/ns-abc.json");
    expect(JSON.parse(value as string)).toEqual({
      kind: "not-stored",
      id: "ns-abc",
      at: NOW.toISOString(),
    });
  });

  it("returns false and never throws with no bucket, a bad id, or a failing put", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await recordLeadEventWith(null, "not-stored", "x", NOW)).toBe(false);
    const b = bucket();
    expect(await recordLeadEventWith(b, "not-stored", "../evil key", NOW)).toBe(
      false,
    );
    expect(await recordLeadEventWith(b, "not-stored", "", NOW)).toBe(false);
    expect(b.put).not.toHaveBeenCalled();
    const bad = bucket({
      put: vi.fn(async () => {
        throw new Error("r2 down");
      }),
    });
    expect(await recordLeadEventWith(bad, "pointer-failed", "abc", NOW)).toBe(
      false,
    );
  });

  it("gives up after two seconds", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const slow = bucket({ put: vi.fn(() => new Promise(() => {})) });
    const p = recordLeadEventWith(slow, "not-stored", "abc", NOW);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await p).toBe(false);
    vi.useRealTimers();
  });

  it("the log line names the kind and nothing else", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = bucket({
      put: vi.fn(async () => {
        throw new Error("secret detail");
      }),
    });
    await recordLeadEventWith(bad, "not-stored", "abc", NOW);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret detail");
  });
});

describe("countLeadEvents24hWith", () => {
  it("counts only markers uploaded in the last 24 hours, over today's and yesterday's prefix", async () => {
    const list = vi.fn(async ({ prefix }: { prefix: string }) =>
      prefix.endsWith("2026-11-29/")
        ? {
            objects: [
              { key: "a", uploaded: new Date("2026-11-29T10:00:00Z") },
              { key: "b", uploaded: new Date("2026-11-29T01:00:00Z") },
            ],
            truncated: false,
          }
        : {
            objects: [
              { key: "c", uploaded: new Date("2026-11-28T16:00:00Z") },
              { key: "d", uploaded: new Date("2026-11-28T14:00:00Z") },
            ],
            truncated: false,
          },
    );
    const n = await countLeadEvents24hWith(bucket({ list }), "not-stored", NOW);
    expect(n).toBe(3);
    expect(list.mock.calls.map((c) => c[0].prefix)).toEqual([
      "lead-events/not-stored/2026-11-29/",
      "lead-events/not-stored/2026-11-28/",
    ]);
  });

  it("follows the cursor while the list is truncated", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        objects: [{ key: "a", uploaded: new Date("2026-11-29T10:00:00Z") }],
        truncated: true,
        cursor: "c1",
      })
      .mockResolvedValueOnce({
        objects: [{ key: "b", uploaded: new Date("2026-11-29T11:00:00Z") }],
        truncated: false,
      })
      .mockResolvedValue({ objects: [], truncated: false });
    expect(
      await countLeadEvents24hWith(bucket({ list }), "pointer-failed", NOW),
    ).toBe(2);
    expect(list.mock.calls[1]![0].cursor).toBe("c1");
  });

  it("shows zero as zero, and null when it cannot count", async () => {
    expect(await countLeadEvents24hWith(bucket(), "not-stored", NOW)).toBe(0);
    expect(await countLeadEvents24hWith(null, "not-stored", NOW)).toBeNull();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = bucket({
      list: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    expect(await countLeadEvents24hWith(bad, "not-stored", NOW)).toBeNull();
  });
});

describe("last stored marker", () => {
  it("writes and reads back the time", async () => {
    const put = vi.fn<(key: string, value: string) => Promise<undefined>>(
      async () => undefined,
    );
    expect(await recordLastStoredWith(bucket({ put }), NOW)).toBe(true);
    expect(put.mock.calls[0]![0]).toBe(LAST_STORED_KEY);
    const get = vi.fn(async () => ({
      text: async () => JSON.stringify({ at: NOW.toISOString() }),
    }));
    expect(await readLastStoredAtWith(bucket({ get }))).toBe(NOW.toISOString());
  });

  it("gives null for no bucket, no marker, a bad marker or an error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await readLastStoredAtWith(null)).toBeNull();
    expect(await readLastStoredAtWith(bucket())).toBeNull();
    const bad = bucket({
      get: vi.fn(async () => ({ text: async () => '{"at":"nope"}' })),
    });
    expect(await readLastStoredAtWith(bad)).toBeNull();
    const boom = bucket({
      get: vi.fn(async () => {
        throw new Error("x");
      }),
    });
    expect(await readLastStoredAtWith(boom)).toBeNull();
    expect(await recordLastStoredWith(null, NOW)).toBe(false);
  });
});

describe("eventKey and the real wrapper", () => {
  it("builds the key from kind, UTC day and id", () => {
    expect(
      eventKey("pointer-failed", "id1", new Date("2026-01-02T23:59:59Z")),
    ).toBe("lead-events/pointer-failed/2026-01-02/id1.json");
  });

  it("recordLeadEvent returns false outside a Cloudflare request, without throwing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await recordLeadEvent("not-stored", "abc")).toBe(false);
  });
});

describe("draft markers (OPS-728)", () => {
  it("a draft-failed marker holds kind, id, time and the reason word only", async () => {
    const b = bucket();
    expect(
      await recordLeadEventWith(
        b,
        "draft-failed",
        "lead-1",
        NOW,
        "no text: no end",
      ),
    ).toBe(true);
    const [key, value] = (b.put as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(key).toBe("lead-events/draft-failed/2026-11-29/lead-1.json");
    expect(JSON.parse(value as string)).toEqual({
      kind: "draft-failed",
      id: "lead-1",
      at: NOW.toISOString(),
      reason: "no text: no end",
    });
  });

  it("a reason outside the closed characters, or missing, is written as other; a long one is cut to 40 characters", async () => {
    const long = await (async () => {
      const b = bucket();
      await recordLeadEventWith(
        b,
        "draft-failed",
        "lead-1",
        NOW,
        "x".repeat(60),
      );
      return JSON.parse(
        (b.put as ReturnType<typeof vi.fn>).mock.calls[0]![1] as string,
      ).reason as string;
    })();
    expect(long).toBe("x".repeat(40));
    for (const reason of [
      "Ana Lopez called 818-555-0100",
      "TypeError",
      "",
      undefined,
    ]) {
      const b = bucket();
      await recordLeadEventWith(b, "draft-failed", "lead-1", NOW, reason);
      const value = (b.put as ReturnType<typeof vi.fn>).mock.calls[0]![1];
      expect(JSON.parse(value as string).reason).toBe("other");
    }
    expect(cleanReason("rule: dollar figure")).toBe("rule: dollar figure");
    expect(cleanReason(42)).toBe("other");
  });

  it("a draft-ok marker holds no reason, and no other kind ever gets one", async () => {
    for (const kind of ["draft-ok", "not-stored", "pointer-failed"] as const) {
      const b = bucket();
      await recordLeadEventWith(b, kind, "lead-1", NOW, "no text: no end");
      const value = (b.put as ReturnType<typeof vi.fn>).mock.calls[0]![1];
      expect(JSON.parse(value as string)).toEqual({
        kind,
        id: "lead-1",
        at: NOW.toISOString(),
      });
    }
  });

  it("reads the newest draft-failed marker over today's and yesterday's prefix", async () => {
    const list = vi.fn(async ({ prefix }: { prefix: string }) =>
      prefix.endsWith("2026-11-29/")
        ? {
            objects: [
              { key: "k/old", uploaded: new Date("2026-11-29T01:00:00Z") },
              { key: "k/new", uploaded: new Date("2026-11-29T10:00:00Z") },
            ],
            truncated: false,
          }
        : {
            objects: [
              { key: "k/older", uploaded: new Date("2026-11-28T20:00:00Z") },
            ],
            truncated: false,
          },
    );
    const get = vi.fn(async (key: string) => ({
      text: async () =>
        JSON.stringify({
          kind: "draft-failed",
          id: key === "k/new" ? "selftest-after-ab12cd34" : "other-id",
          at: "2026-11-29T10:00:00.000Z",
          reason: "no text: no end",
        }),
    }));
    expect(
      await readNewestLeadEventWith(bucket({ list, get }), "draft-failed", NOW),
    ).toEqual({
      id: "selftest-after-ab12cd34",
      at: "2026-11-29T10:00:00.000Z",
      reason: "no text: no end",
    });
    expect(get).toHaveBeenCalledWith("k/new");
    expect(list.mock.calls.map((c) => c[0].prefix)).toEqual([
      "lead-events/draft-failed/2026-11-29/",
      "lead-events/draft-failed/2026-11-28/",
    ]);
  });

  it("gives null with no bucket, no marker, an unreadable marker or an error, and never throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await readNewestLeadEventWith(null, "draft-failed", NOW)).toBeNull();
    expect(
      await readNewestLeadEventWith(bucket(), "draft-failed", NOW),
    ).toBeNull();
    const junk = bucket({
      list: vi.fn(async () => ({
        objects: [{ key: "k", uploaded: new Date("2026-11-29T10:00:00Z") }],
        truncated: false,
      })),
      get: vi.fn(async () => ({ text: async () => "not json" })),
    });
    expect(await readNewestLeadEventWith(junk, "draft-failed", NOW)).toBeNull();
    const bad = bucket({
      list: vi.fn(async () => {
        throw new Error("r2 down");
      }),
    });
    expect(await readNewestLeadEventWith(bad, "draft-failed", NOW)).toBeNull();
  });

  it("cleans a reason read back from a marker, so a hand-written one cannot reach /api/health", async () => {
    const b = bucket({
      list: vi.fn(async () => ({
        objects: [{ key: "k", uploaded: new Date("2026-11-29T10:00:00Z") }],
        truncated: false,
      })),
      get: vi.fn(async () => ({
        text: async () =>
          JSON.stringify({
            id: "lead-1",
            at: "2026-11-29T10:00:00.000Z",
            reason: "Ana Lopez",
          }),
      })),
    });
    expect(
      (await readNewestLeadEventWith(b, "draft-failed", NOW))?.reason,
    ).toBe("other");
  });
});

describe("recordDraftEvent and recordDraftOutcome (OPS-728)", () => {
  it("keeps no reply needed apart from a failure, so health never counts it as one", () => {
    expect(draftEventKind(null)).toBe("draft-ok");
    expect(draftEventKind("no reply needed")).toBe("draft-none");
    expect(draftEventKind("rule: staff note")).toBe("draft-failed");
    expect(draftEventKind("budget")).toBe("draft-failed");
  });

  it("answers false and never throws outside a request, for a made draft and a failed one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await recordDraftEvent("lead-1", null)).toBe(false);
    expect(await recordDraftEvent("lead-1", "budget")).toBe(false);
  });
});
