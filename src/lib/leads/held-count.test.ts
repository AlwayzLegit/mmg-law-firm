import { describe, expect, it } from "vitest";

import { HELD_STALE_MS, countHeldLeads, readHeldLeads } from "./held-count";

describe("countHeldLeads", () => {
  it("counts held objects and leaves selftest objects out", async () => {
    const bucket = {
      list: async () => ({
        objects: [
          { key: "held-leads/2026-11-28/a.json" },
          { key: "held-leads/selftest/replay/b.json" },
          { key: "held-leads/2026-11-28/c.json" },
        ],
        truncated: false,
      }),
    };
    expect(await countHeldLeads(bucket)).toBe(2);
  });

  it("follows the cursor and stops at 1,000 keys", async () => {
    let calls = 0;
    const bucket = {
      list: async ({ limit }: { limit?: number }) => {
        calls++;
        const n = Math.min(limit ?? 1000, 600);
        return {
          objects: Array.from({ length: n }, (_, i) => ({
            key: `held-leads/d/${calls}-${i}.json`,
          })),
          truncated: true,
          cursor: `c${calls}`,
        };
      },
    };
    expect(await countHeldLeads(bucket)).toBe(1000);
    expect(calls).toBe(2);
  });

  it("is 0 for an empty bucket", async () => {
    expect(
      await countHeldLeads({
        list: async () => ({ objects: [], truncated: false }),
      }),
    ).toBe(0);
  });

  it("is null when there is no bucket or the list throws, never an error", async () => {
    expect(await countHeldLeads(null)).toBeNull();
    expect(await countHeldLeads(undefined)).toBeNull();
    expect(
      await countHeldLeads({
        list: async () => {
          throw new Error("r2 down");
        },
      }),
    ).toBeNull();
  });

  it("counts held objects older than two hours as stale, selftest left out (MMG-L1)", async () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const bucket = {
      list: async () => ({
        objects: [
          { key: "held-leads/d/a.json", uploaded: new Date(now - HELD_STALE_MS - 1) },
          { key: "held-leads/d/b.json", uploaded: new Date(now - HELD_STALE_MS + 60_000) },
          { key: "held-leads/d/c.json", uploaded: "2026-12-01T00:00:00Z" },
          { key: "held-leads/d/d.json" },
          { key: "held-leads/selftest/e.json", uploaded: new Date(0) },
        ],
        truncated: false,
      }),
    };
    expect(HELD_STALE_MS).toBe(2 * 60 * 60 * 1000);
    expect(await readHeldLeads(bucket, now)).toEqual({ count: 4, stale: 2 });
  });

  it("gives null for both numbers when there is no bucket or the list throws", async () => {
    expect(await readHeldLeads(null)).toEqual({ count: null, stale: null });
    expect(
      await readHeldLeads({
        list: async () => {
          throw new Error("r2 down");
        },
      }),
    ).toEqual({ count: null, stale: null });
  });
});
