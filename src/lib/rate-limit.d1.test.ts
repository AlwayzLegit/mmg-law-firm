import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { nodeD1 } from "@/test/node-d1";

// MMG-9: in D1 mode with no Supabase variable the rate limiter must count in the
// database (one counter for every isolate), not in the per-isolate memory bucket,
// which on Workers is close to no limit at all.

let binding: unknown;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({ env: binding ? { DB: binding } : {} }),
}));
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/supabase/server", () => ({
  isSupabaseConfigured: () => false,
}));

import { checkRateLimit } from "./rate-limit";

const SCHEMA_SQL = readFileSync(
  join(process.cwd(), "migrations/d1/0001_schema.sql"),
  "utf8",
);

describe("checkRateLimit in D1 mode with no Supabase variables (MMG-9)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    binding = undefined;
  });

  it("counts in the D1 rate_limits table and refuses the request over the limit", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const raw = new DatabaseSync(":memory:");
    raw.exec(SCHEMA_SQL);
    binding = nodeD1(raw);
    const key = "leads:203.0.113.9"; // a documentation address (RFC 5737)

    for (let i = 0; i < 3; i++) {
      expect(await checkRateLimit(key, 3)).toEqual({ allowed: true });
    }
    const over = await checkRateLimit(key, 3);
    expect(over.allowed).toBe(false);

    const row = raw
      .prepare("SELECT count FROM rate_limits WHERE key = ?")
      .get(key) as { count: number } | undefined;
    expect(Number(row?.count)).toBe(4);
  });
});
