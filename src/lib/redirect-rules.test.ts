import { describe, expect, it } from "vitest";

import {
  makeRedirectCache,
  supabaseRestReader,
  toRuleMap,
  type RedirectReader,
  type RedirectRow,
} from "./redirect-rules";

const ROWS: RedirectRow[] = [
  { source_path: "/old", destination: "/new", permanent: true },
  { source_path: "/temp", destination: "/there", permanent: false },
];

// Audit MMG-M4.
describe("toRuleMap", () => {
  it("keys the rules by source path and skips a broken row", () => {
    const map = toRuleMap([...ROWS, { source_path: 5, destination: "/x", permanent: true } as unknown as RedirectRow]);
    expect(map.size).toBe(2);
    expect(map.get("/old")).toEqual({ destination: "/new", permanent: true });
    expect(map.get("/temp")).toEqual({ destination: "/there", permanent: false });
  });
});

describe("supabaseRestReader", () => {
  it("answers null, without a request, when Supabase is not configured", async () => {
    let calls = 0;
    const doFetch = (async () => {
      calls += 1;
      return new Response("[]");
    }) as unknown as typeof fetch;
    expect(await supabaseRestReader("", "key", doFetch)()).toBeNull();
    expect(await supabaseRestReader("https://x.example", undefined, doFetch)()).toBeNull();
    expect(calls).toBe(0);
  });

  it("reads the rows with the anon key and throws on a refusal", async () => {
    const seen: string[] = [];
    const ok = (async (url: string, init: RequestInit) => {
      seen.push(url, (init.headers as Record<string, string>).apikey);
      return new Response(JSON.stringify(ROWS));
    }) as unknown as typeof fetch;
    expect(await supabaseRestReader("https://x.example", "anon", ok)()).toEqual(ROWS);
    expect(seen).toEqual(["https://x.example/rest/v1/redirects?select=source_path,destination,permanent", "anon"]);

    const refused = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    let message = "";
    try {
      await supabaseRestReader("https://x.example", "anon", refused)();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe("HTTP 503");
  });
});

describe("makeRedirectCache", () => {
  function setup(readers: RedirectReader[]) {
    let t = 1_000;
    let reads = 0;
    const warnings: string[] = [];
    const get = makeRedirectCache({
      reader: () => {
        const r = readers[Math.min(reads, readers.length - 1)];
        reads += 1;
        return r;
      },
      ttlMs: 60_000,
      now: () => t,
      warn: (line) => warnings.push(line),
    });
    return {
      get,
      warnings,
      reads: () => reads,
      advance: (ms: number) => {
        t += ms;
      },
    };
  }
  const good: RedirectReader = async () => ROWS;
  const bad: RedirectReader = async () => {
    throw new Error("HTTP 503");
  };

  it("reads the store once per window", async () => {
    const c = setup([good]);
    expect((await c.get()).get("/old")?.destination).toBe("/new");
    await c.get();
    expect(c.reads()).toBe(1);
    c.advance(60_001);
    await c.get();
    expect(c.reads()).toBe(2);
    expect(c.warnings).toEqual([]);
  });

  it("keeps the last good rules when a later read fails, and says so", async () => {
    const c = setup([good, bad]);
    await c.get();
    c.advance(60_001);
    const map = await c.get();
    expect(map.get("/old")).toEqual({ destination: "/new", permanent: true });
    expect(c.warnings).toEqual(["[redirects] read failed (HTTP 503); keeping 2 rule(s) from the last good read"]);
    // The failure is cached for one window too: no read per request.
    await c.get();
    expect(c.reads()).toBe(2);
  });

  it("a first read that fails gives no rules and one warning, never a throw", async () => {
    const c = setup([bad]);
    expect((await c.get()).size).toBe(0);
    expect(c.warnings.length).toBe(1);
  });

  it("no configured store means no rules and no warning", async () => {
    const c = setup([async () => null]);
    expect((await c.get()).size).toBe(0);
    expect(c.warnings).toEqual([]);
  });

  it("rules removed in the admin go away at the next good read", async () => {
    const c = setup([good, async () => [ROWS[1]]]);
    await c.get();
    c.advance(60_001);
    const map = await c.get();
    expect(map.has("/old")).toBe(false);
    expect(map.has("/temp")).toBe(true);
  });
});
