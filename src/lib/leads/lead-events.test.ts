import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("not in a request");
  },
}));

import {
  countLeadEvents24hWith,
  eventKey,
  LAST_STORED_KEY,
  readLastStoredAtWith,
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
