import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  TAG_READ_DEADLINE_MS,
  TAG_READ_SKIP_MS,
  TAG_WRITE_DEADLINE_MS,
  TIMEOUT_PREFIX,
  WRITE_TIMEOUT_PREFIX,
  readTagCacheTimeouts,
  withReadDeadline,
  withWriteDeadline,
} from "./tag-cache-deadline";

const never = () => new Promise<never>(() => {});

type Method = (...args: unknown[]) => Promise<unknown>;
type Cache = {
  getLastRevalidated: Method;
  hasBeenRevalidated: Method;
  isStale: Method;
  writeTags: Method;
};

function makeCache(overrides: Partial<Cache> = {}): Cache {
  return {
    getLastRevalidated: vi.fn(async () => 1234),
    hasBeenRevalidated: vi.fn(async () => true),
    isStale: vi.fn(async () => true),
    writeTags: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("withReadDeadline (OPS-755)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T18:48:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("uses the 2 s deadline and 60 s skip the plan names", () => {
    expect(TAG_READ_DEADLINE_MS).toBe(2000);
    expect(TAG_READ_SKIP_MS).toBe(60000);
    expect(TIMEOUT_PREFIX).toBe("diagnostics/tag-cache-timeouts/");
  });

  it("(a) passes a fast answer through unchanged for all three methods", async () => {
    const cache = makeCache();
    const onTimeout = vi.fn();
    withReadDeadline(cache, { onTimeout });
    expect(await cache.getLastRevalidated(["t"])).toBe(1234);
    expect(await cache.hasBeenRevalidated(["t"])).toBe(true);
    expect(await cache.isStale(["t"])).toBe(true);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("(b) answers 0 or false at 2,000 ms for a read that never settles, and calls onTimeout once", async () => {
    const cache = makeCache({
      getLastRevalidated: vi.fn(never),
      hasBeenRevalidated: vi.fn(never),
      isStale: vi.fn(never),
    });
    const onTimeout = vi.fn();
    withReadDeadline(cache, { onTimeout });
    const a = cache.getLastRevalidated(["t"]);
    const b = cache.hasBeenRevalidated(["t"]);
    const c = cache.isStale(["t"]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await a).toBe(0);
    expect(await b).toBe(false);
    expect(await c).toBe(false);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout).toHaveBeenCalledWith("getLastRevalidated");
  });

  it("(c) the next call within 60 s answers at once without calling the original", async () => {
    const original = vi.fn(never);
    const cache = makeCache({ getLastRevalidated: original });
    withReadDeadline(cache);
    const first = cache.getLastRevalidated(["t"]);
    await vi.advanceTimersByTimeAsync(2000);
    await first;
    expect(original).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await cache.getLastRevalidated(["t"])).toBe(0);
    expect(await cache.isStale(["t"])).toBe(false);
    expect(original).toHaveBeenCalledTimes(1);
  });

  it("(d) after 60 s the original is called again", async () => {
    const original = vi.fn(never);
    const cache = makeCache({ getLastRevalidated: original });
    withReadDeadline(cache);
    const first = cache.getLastRevalidated(["t"]);
    await vi.advanceTimersByTimeAsync(2000);
    await first;
    await vi.advanceTimersByTimeAsync(60_000);
    const second = cache.getLastRevalidated(["t"]);
    expect(original).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await second).toBe(0);
  });

  it("(e) a rejected original rejects as before, and starts no skip window", async () => {
    const original = vi
      .fn()
      .mockRejectedValueOnce(new Error("shard error"))
      .mockResolvedValueOnce(77);
    const cache = makeCache({ getLastRevalidated: original });
    const onTimeout = vi.fn();
    withReadDeadline(cache, { onTimeout });
    await expect(cache.getLastRevalidated(["t"])).rejects.toThrow(
      "shard error",
    );
    expect(await cache.getLastRevalidated(["t"])).toBe(77);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("(f) writeTags is the same function after wrapping", () => {
    const cache = makeCache();
    const writeTags = cache.writeTags;
    withReadDeadline(cache);
    expect(cache.writeTags).toBe(writeTags);
  });

  it("a failing onTimeout never fails the page", async () => {
    const cache = makeCache({ isStale: vi.fn(never) });
    withReadDeadline(cache, {
      onTimeout: () => {
        throw new Error("marker failed");
      },
    });
    const p = cache.isStale(["t"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await p).toBe(false);
  });

  it("leaves a method the instance does not have alone", () => {
    const cache: Record<string, unknown> = {
      getLastRevalidated: vi.fn(async () => 1),
    };
    withReadDeadline(cache);
    expect("isStale" in cache).toBe(false);
  });
});

describe("readTagCacheTimeouts (OPS-755)", () => {
  const now = Date.parse("2026-12-21T20:00:00.000Z");

  it("(g) counts only keys uploaded in the last 24 hours", async () => {
    const list = vi.fn(async () => ({
      objects: [
        { key: `${TIMEOUT_PREFIX}a`, uploaded: new Date(now - 60_000) },
        { key: `${TIMEOUT_PREFIX}b`, uploaded: new Date(now - 23 * 3600_000) },
        { key: `${TIMEOUT_PREFIX}c`, uploaded: new Date(now - 25 * 3600_000) },
        { key: `${TIMEOUT_PREFIX}2026-12-21T19:00:00.000Z` },
        { key: `${TIMEOUT_PREFIX}2026-12-01T19:00:00.000Z` },
      ],
      truncated: false,
    }));
    expect(await readTagCacheTimeouts({ list }, now)).toBe(3);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: TIMEOUT_PREFIX }),
    );
  });

  it("starts the listing after the 24 hour cutoff, so 1,000 old markers cannot hide a recent one (Codex review of OPS-755)", async () => {
    const old = Array.from({ length: 1000 }, (_, i) => ({
      key: `${TIMEOUT_PREFIX}2026-11-${String(1 + (i % 28)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`,
      uploaded: new Date(now - 40 * 24 * 3600_000),
    }));
    const recent = {
      key: `${TIMEOUT_PREFIX}2026-12-21T19:30:00.000Z`,
      uploaded: new Date(now - 1800_000),
    };
    // A bucket like R2: keys in order, startAfter exclusive, then the limit.
    const all = [...old, recent].sort((a, b) => (a.key < b.key ? -1 : 1));
    const list = vi.fn(
      async (o: { prefix: string; limit?: number; startAfter?: string }) => {
        const rows = all.filter(
          (r) =>
            r.key.startsWith(o.prefix) &&
            (o.startAfter === undefined || r.key > o.startAfter),
        );
        return {
          objects: rows.slice(0, o.limit ?? 1000),
          truncated: rows.length > (o.limit ?? 1000),
        };
      },
    );
    expect(await readTagCacheTimeouts({ list }, now)).toBe(1);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        startAfter: `${TIMEOUT_PREFIX}2026-12-20T20:00:00.000Z`,
      }),
    );
  });

  it("is 0, a number, when there are no markers", async () => {
    const list = async () => ({ objects: [], truncated: false });
    expect(await readTagCacheTimeouts({ list }, now)).toBe(0);
  });

  it("follows the cursor and stops at 1,000 keys", async () => {
    const page = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        key: `${TIMEOUT_PREFIX}${i}`,
        uploaded: new Date(now - 1000),
      }));
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        objects: page(600),
        truncated: true,
        cursor: "c1",
      })
      .mockResolvedValueOnce({
        objects: page(400),
        truncated: true,
        cursor: "c2",
      });
    expect(await readTagCacheTimeouts({ list }, now)).toBe(1000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("returns null when there is no bucket or the list fails", async () => {
    expect(await readTagCacheTimeouts(null, now)).toBeNull();
    expect(await readTagCacheTimeouts(undefined, now)).toBeNull();
    const list = async () => {
      throw new Error("r2 down");
    };
    expect(await readTagCacheTimeouts({ list }, now)).toBeNull();
  });
});

// A tag write that never answers, taking the tags like the real one.
const neverWrite: (tags: string[]) => Promise<never> = () => never();

describe("withWriteDeadline (OPS-796)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T15:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("uses a 5 s deadline and a marker prefix apart from the read markers", () => {
    expect(TAG_WRITE_DEADLINE_MS).toBe(5000);
    expect(WRITE_TIMEOUT_PREFIX).toBe("diagnostics/tag-cache-write-timeouts/");
    expect(WRITE_TIMEOUT_PREFIX.startsWith(TIMEOUT_PREFIX)).toBe(false);
  });

  it("(a) a write that answers in time resolves, calls the original once with the tags, and leaves no marker", async () => {
    const write = vi.fn(async () => undefined);
    const onTimeout = vi.fn();
    const keepAlive = vi.fn();
    const wrapped = withWriteDeadline<[string[]]>(write, {
      onTimeout,
      keepAlive,
    });
    const done = wrapped(["_N_T_/a"]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(done).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(["_N_T_/a"]);
    await vi.advanceTimersByTimeAsync(TAG_WRITE_DEADLINE_MS * 2);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(keepAlive).not.toHaveBeenCalled();
  });

  it("(b) a write that rejects in time rejects as the original does, with no marker", async () => {
    const boom = new Error("shard error");
    const onTimeout = vi.fn();
    const keepAlive = vi.fn();
    const wrapped = withWriteDeadline<[string[]]>(
      async () => {
        throw boom;
      },
      { onTimeout, keepAlive },
    );
    await expect(wrapped(["t"])).rejects.toBe(boom);
    await vi.advanceTimersByTimeAsync(TAG_WRITE_DEADLINE_MS * 2);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(keepAlive).not.toHaveBeenCalled();
  });

  it("(c) a write that hangs resolves at 5000 ms, calls onTimeout once and hands the pending write to keepAlive", async () => {
    const onTimeout = vi.fn();
    const kept: Promise<unknown>[] = [];
    const wrapped = withWriteDeadline<[string[]]>(neverWrite, {
      onTimeout,
      keepAlive: (p) => kept.push(p),
    });
    let resolved = false;
    const done = wrapped(["t"]).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(TAG_WRITE_DEADLINE_MS - 1);
    expect(resolved).toBe(false);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(resolved).toBe(true);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(kept).toHaveLength(1);
  });

  it("(d) a hung write that later settles or rejects never throws, and the late failure is logged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const keptA: Promise<unknown>[] = [];
    const late = withWriteDeadline<[string[]]>(
      () => new Promise<void>((resolve) => setTimeout(resolve, 8000)),
      { keepAlive: (p) => keptA.push(p) },
    );
    const a = late(["t"]);
    await vi.advanceTimersByTimeAsync(TAG_WRITE_DEADLINE_MS);
    await a;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(keptA[0]).resolves.toBeUndefined();

    const keptB: Promise<unknown>[] = [];
    const lateFail = withWriteDeadline<[string[]]>(
      () =>
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error("late")), 8000),
        ),
      { keepAlive: (p) => keptB.push(p) },
    );
    const b = lateFail(["t"]);
    await vi.advanceTimersByTimeAsync(TAG_WRITE_DEADLINE_MS);
    await b;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(keptB[0]).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it("(e) a throwing onTimeout or keepAlive never fails the save, and each timed-out write is attempted and counted (no skip window)", async () => {
    const onTimeout = vi.fn(() => {
      throw new Error("marker failed");
    });
    const keepAlive = vi.fn(() => {
      throw new Error("no ctx");
    });
    const wrapped = withWriteDeadline<[string[]]>(neverWrite, {
      onTimeout,
      keepAlive,
    });
    const first = wrapped(["a"]);
    await vi.advanceTimersByTimeAsync(TAG_WRITE_DEADLINE_MS);
    await expect(first).resolves.toBeUndefined();
    const second = wrapped(["b"]);
    await vi.advanceTimersByTimeAsync(TAG_WRITE_DEADLINE_MS);
    await expect(second).resolves.toBeUndefined();
    expect(onTimeout).toHaveBeenCalledTimes(2);
  });

  it("(f) a custom deadline is used", async () => {
    const onTimeout = vi.fn();
    const wrapped = withWriteDeadline<[string[]]>(neverWrite, {
      deadlineMs: 100,
      onTimeout,
    });
    const done = wrapped([]);
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });
});

describe("readTagCacheTimeouts with the write prefix (OPS-796)", () => {
  const now = Date.parse("2026-12-24T20:00:00.000Z");

  it("lists the write prefix and counts only write markers of the last 24 hours", async () => {
    const list = vi.fn(async () => ({
      objects: [
        { key: `${WRITE_TIMEOUT_PREFIX}a`, uploaded: new Date(now - 60_000) },
        {
          key: `${WRITE_TIMEOUT_PREFIX}b`,
          uploaded: new Date(now - 30 * 3600_000),
        },
        { key: `${WRITE_TIMEOUT_PREFIX}2026-12-24T19:00:00.000Z` },
      ],
      truncated: false,
    }));
    expect(
      await readTagCacheTimeouts({ list }, now, WRITE_TIMEOUT_PREFIX),
    ).toBe(2);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        prefix: WRITE_TIMEOUT_PREFIX,
        startAfter: `${WRITE_TIMEOUT_PREFIX}${new Date(now - 86_400_000).toISOString()}`,
      }),
    );
  });

  it("the read count still lists the read prefix by default", async () => {
    const list = vi.fn(async () => ({ objects: [], truncated: false }));
    expect(await readTagCacheTimeouts({ list }, now)).toBe(0);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: TIMEOUT_PREFIX }),
    );
  });
});
