import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HEALTH_CACHE_MS,
  cachedHealth,
  resetHealthCache,
} from "./health-cache";

describe("cachedHealth (audit MMG-M7)", () => {
  afterEach(() => resetHealthCache());

  it("builds once and serves the same body for 15 seconds", async () => {
    let t = 1_000_000;
    const now = () => t;
    let n = 0;
    const build = vi.fn(async () => ({ ok: true, n: ++n }));
    expect(HEALTH_CACHE_MS).toBe(15_000);
    expect(await cachedHealth(build, now)).toEqual({ ok: true, n: 1 });
    t += HEALTH_CACHE_MS - 1;
    expect(await cachedHealth(build, now)).toEqual({ ok: true, n: 1 });
    expect(build).toHaveBeenCalledTimes(1);
    t += 1;
    expect(await cachedHealth(build, now)).toEqual({ ok: true, n: 2 });
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("shares one build between calls that arrive together", async () => {
    let release!: (v: { ok: boolean }) => void;
    const build = vi.fn(
      () => new Promise<{ ok: boolean }>((r) => (release = r)),
    );
    const a = cachedHealth(build, () => 5);
    const b = cachedHealth(build, () => 6);
    release({ ok: false });
    expect(await a).toEqual({ ok: false });
    expect(await b).toEqual({ ok: false });
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("does not keep a build that throws", async () => {
    const build = vi
      .fn<() => Promise<{ ok: boolean }>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ ok: true });
    await expect(cachedHealth(build, () => 10)).rejects.toThrow("boom");
    await Promise.resolve();
    expect(await cachedHealth(build, () => 11)).toEqual({ ok: true });
    expect(build).toHaveBeenCalledTimes(2);
  });
});
