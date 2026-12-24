import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  configured: vi.fn(),
  abortSignal: vi.fn(),
  rpc: vi.fn(),
  rpcAbortSignal: vi.fn(),
  from: vi.fn(),
  select: vi.fn(),
  eq: vi.fn(),
  limit: vi.fn(),
  countEvents: vi.fn(),
  lastStored: vi.fn(),
  newestEvent: vi.fn(),
  heldBucket: vi.fn(),
  pathTest: vi.fn(),
}));
vi.mock("@/lib/leads/held-bucket", () => ({ getHeldBucket: mocks.heldBucket }));
// The 15 second cache (audit MMG-M7) has its own test; here every call builds.
vi.mock("@/lib/health-cache", () => ({
  cachedHealth: <T>(build: () => Promise<T>) => build(),
}));
vi.mock("@/lib/supabase/server", () => ({
  isSupabaseConfigured: mocks.configured,
  getStaticSupabase: () => ({ from: mocks.from, rpc: mocks.rpc }),
}));
vi.mock("@/lib/leads/lead-events", () => ({
  countLeadEvents24h: mocks.countEvents,
  readLastStoredAt: mocks.lastStored,
  readNewestLeadEvent: mocks.newestEvent,
}));
vi.mock("@/lib/leads/path-test", () => ({ readPathTest: mocks.pathTest }));
vi.mock("@/lib/env", () => ({
  env: {
    NODE_ENV: "test",
    NEXT_PUBLIC_SITE_URL: "https://www.mmg-lawfirm.com",
  },
}));
import * as routeModule from "./route";
import { DATABASE_TIMEOUT_MS, classifyDatabaseFailure } from "@/lib/health";

const { GET } = routeModule;
// Thirteen keys since OPS-796 (tagCacheWriteTimeouts24h, the tag cache writes that hit their 5 s
// deadline in the last 24 hours); twelve since OPS-755: the five of OPS-27, two server-error counts (OPS-21),
// the leads block (OPS-372), the number of held enquiries (OPS-399), the
// database in use (db, OPS-467), the number of held enquiries older than
// two hours (heldLeadsStale, MMG-L1) and the tag cache hangs absorbed in the
// last 24 hours (tagCacheTimeouts24h, OPS-755).
const HEALTHY_KEYS = [
  "db",
  "env",
  "errors24h",
  "errors3h",
  "failing",
  "heldLeads",
  "heldLeadsStale",
  "leads",
  "ok",
  "status",
  "tagCacheTimeouts24h",
  "tagCacheWriteTimeouts24h",
  "timestamp",
];

// One more key while the database check fails (OPS-348): databaseFailure.
const FAILING_KEYS = [...HEALTHY_KEYS, "databaseFailure"].sort();

const PATH_TEST = {
  at: "2026-12-21T16:41:30.000Z",
  firstAt: "2026-12-21T16:41:30.000Z",
  ok: true,
  stages: { pointer: "ok", draft: "ok", email: "ok", alert: "ok" },
  devices: 2,
};

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.heldBucket.mockResolvedValue({
      list: async () => ({ objects: [], truncated: false }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.configured.mockReturnValue(true);
    mocks.from.mockReturnValue({ select: mocks.select });
    mocks.select.mockReturnValue({ eq: mocks.eq });
    mocks.eq.mockReturnValue({ limit: mocks.limit });
    mocks.limit.mockReturnValue({ abortSignal: mocks.abortSignal });
    mocks.abortSignal.mockResolvedValue({
      data: [{ id: "private-row-id" }],
      error: null,
    });
    mocks.countEvents.mockImplementation(async (kind: string) =>
      kind === "not-stored"
        ? 2
        : kind === "draft-ok"
          ? 5
          : kind === "draft-failed"
            ? 3
            : 1,
    );
    mocks.newestEvent.mockResolvedValue({
      id: "lead-9",
      at: "2026-11-29T13:00:00.000Z",
      reason: "no text: no end",
    });
    mocks.lastStored.mockResolvedValue("2026-11-29T14:00:00.000Z");
    mocks.pathTest.mockResolvedValue(PATH_TEST);
    mocks.rpc.mockReturnValue({ abortSignal: mocks.rpcAbortSignal });
    mocks.rpcAbortSignal.mockResolvedValue({
      data: [{ errors24h: 4, errors3h: 1 }],
      error: null,
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("answers 200 healthy with only the twelve keys, and reads one published row", async () => {
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(HEALTHY_KEYS);
    // Healthy: the key is absent, not null (OPS-348).
    expect("databaseFailure" in body).toBe(false);
    expect(body).toMatchObject({
      ok: true,
      status: "healthy",
      env: "test",
      failing: [],
      errors24h: 4,
      errors3h: 1,
    });
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    expect(JSON.stringify(body)).not.toContain("private-row-id");
    expect(mocks.from).toHaveBeenCalledWith("practice_areas");
    expect(mocks.select).toHaveBeenCalledWith("id");
    expect(mocks.eq).toHaveBeenCalledWith("is_published", true);
    expect(mocks.limit).toHaveBeenCalledWith(1);
  });

  it("names the database in use as one word: supabase by default, d1 when DATA_PROVIDER is d1 (OPS-467)", async () => {
    expect((await (await GET()).json()).db).toBe("supabase");
    vi.stubEnv("DATA_PROVIDER", "d1");
    try {
      const body = await (await GET()).json();
      expect(body.db).toBe("d1");
      expect(body.ok).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("carries the leads block: last stored time, two counts, the draft counts and the newest draft failure (OPS-728), counts and words only", async () => {
    const body = await (await GET()).json();
    expect(body.leads).toEqual({
      lastStoredAt: "2026-11-29T14:00:00.000Z",
      failedStores24h: 2,
      failedPointers24h: 1,
      drafts24h: { ok: 5, failed: 3 },
      lastDraftFailure: {
        reason: "no text: no end",
        at: "2026-11-29T13:00:00.000Z",
        rehearsal: false,
      },
      pathTest: PATH_TEST,
    });
    expect(mocks.countEvents).toHaveBeenCalledWith("not-stored");
    expect(mocks.countEvents).toHaveBeenCalledWith("pointer-failed");
    expect(mocks.countEvents).toHaveBeenCalledWith("draft-ok");
    expect(mocks.countEvents).toHaveBeenCalledWith("draft-failed");
    expect(mocks.newestEvent).toHaveBeenCalledWith("draft-failed");
    // the lead id of the marker never reaches the page
    expect(JSON.stringify(body)).not.toContain("lead-9");
  });

  it("marks the failure as the rehearsal when the marker is of a selftest id", async () => {
    mocks.newestEvent.mockResolvedValue({
      id: "selftest-after-ab12cd34",
      at: "2026-11-29T13:00:00.000Z",
      reason: "timeout",
    });
    const body = await (await GET()).json();
    expect(body.leads.lastDraftFailure).toEqual({
      reason: "timeout",
      at: "2026-11-29T13:00:00.000Z",
      rehearsal: true,
    });
    expect(JSON.stringify(body)).not.toContain("selftest-after");
  });

  it("shows drafts24h as zeros and no failure when no draft was tried, and null when the draft counts cannot be read", async () => {
    mocks.countEvents.mockImplementation(async (kind: string) =>
      kind.startsWith("draft") ? 0 : 1,
    );
    mocks.newestEvent.mockResolvedValue(null);
    let body = await (await GET()).json();
    expect(body.leads.drafts24h).toEqual({ ok: 0, failed: 0 });
    expect(body.leads.lastDraftFailure).toBeNull();
    mocks.countEvents.mockImplementation(async (kind: string) =>
      kind === "draft-failed" ? null : 1,
    );
    body = await (await GET()).json();
    expect(body.leads.drafts24h).toBeNull();
  });

  it("gives null leads counts, and stays 200 healthy, when the bucket cannot be read", async () => {
    mocks.countEvents.mockResolvedValue(null);
    mocks.newestEvent.mockResolvedValue(null);
    mocks.lastStored.mockResolvedValue(null);
    mocks.pathTest.mockResolvedValue(null);
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.leads).toEqual({
      lastStoredAt: null,
      failedStores24h: null,
      failedPointers24h: null,
      drafts24h: null,
      lastDraftFailure: null,
      pathTest: null,
    });
  });

  it("shows the daily lead path test (OPS-736) as words, a count and times, and never lets it change ok", async () => {
    mocks.pathTest.mockResolvedValue({
      ...PATH_TEST,
      ok: false,
      stages: { pointer: "ok", draft: "failed", email: "ok", alert: "ok" },
      devices: 0,
    });
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.failing).toEqual([]);
    expect(body.leads.pathTest.stages.draft).toBe("failed");
    expect(body.leads.pathTest.devices).toBe(0);
  });

  it("shows the number of held enquiries, selftest objects left out, and never lets it change ok", async () => {
    mocks.heldBucket.mockResolvedValue({
      list: async () => ({
        objects: [
          { key: "held-leads/2026-11-28/a.json" },
          { key: "held-leads/2026-11-28/b.json" },
          { key: "held-leads/selftest/c.json" },
        ],
        truncated: false,
      }),
    });
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.heldLeads).toBe(2);
    expect(JSON.stringify(body)).not.toContain("held-leads/");
  });

  it("counts held enquiries older than two hours as heldLeadsStale, and never lets it change ok (MMG-L1)", async () => {
    const now = Date.now();
    mocks.heldBucket.mockResolvedValue({
      list: async () => ({
        objects: [
          {
            key: "held-leads/d/old.json",
            uploaded: new Date(now - 3 * 3600_000),
          },
          { key: "held-leads/d/new.json", uploaded: new Date(now - 60_000) },
          {
            key: "held-leads/selftest/old.json",
            uploaded: new Date(now - 9 * 3600_000),
          },
        ],
        truncated: false,
      }),
    });
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.heldLeads).toBe(2);
    expect(body.heldLeadsStale).toBe(1);
  });

  it("shows tagCacheTimeouts24h as a number (0 with no markers), counts only the last 24 hours, and never lets it change ok (OPS-755)", async () => {
    let body = await (await GET()).json();
    expect(body.tagCacheTimeouts24h).toBe(0);
    const now = Date.now();
    mocks.heldBucket.mockResolvedValue({
      list: async ({ prefix }: { prefix: string }) => ({
        objects:
          prefix === "diagnostics/tag-cache-timeouts/"
            ? [
                {
                  key: "diagnostics/tag-cache-timeouts/a",
                  uploaded: new Date(now - 3600_000),
                },
                {
                  key: "diagnostics/tag-cache-timeouts/b",
                  uploaded: new Date(now - 30 * 3600_000),
                },
              ]
            : [],
        truncated: false,
      }),
    });
    const res = await GET();
    body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.failing).toEqual([]);
    expect(body.tagCacheTimeouts24h).toBe(1);
    expect(body.heldLeads).toBe(0);
    expect(JSON.stringify(body)).not.toContain("diagnostics/");
  });

  it("answers tagCacheTimeouts24h null when there is no bucket or the list throws, and stays healthy (OPS-755)", async () => {
    mocks.heldBucket.mockResolvedValue(null);
    const none = await (await GET()).json();
    expect(none.tagCacheTimeouts24h).toBeNull();
    mocks.heldBucket.mockResolvedValue({
      list: async () => {
        throw new Error("r2 down");
      },
    });
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).tagCacheTimeouts24h).toBeNull();
  });

  it("shows tagCacheWriteTimeouts24h as a number (0 with no markers), counts only write markers of the last 24 hours, and never lets it change ok (OPS-796)", async () => {
    let body = await (await GET()).json();
    expect(body.tagCacheWriteTimeouts24h).toBe(0);
    const now = Date.now();
    mocks.heldBucket.mockResolvedValue({
      list: async ({ prefix }: { prefix: string }) => ({
        objects:
          prefix === "diagnostics/tag-cache-write-timeouts/"
            ? [
                {
                  key: "diagnostics/tag-cache-write-timeouts/a",
                  uploaded: new Date(now - 3600_000),
                },
                {
                  key: "diagnostics/tag-cache-write-timeouts/b",
                  uploaded: new Date(now - 2 * 3600_000),
                },
                {
                  key: "diagnostics/tag-cache-write-timeouts/c",
                  uploaded: new Date(now - 30 * 3600_000),
                },
              ]
            : [],
        truncated: false,
      }),
    });
    const res = await GET();
    body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.failing).toEqual([]);
    expect(body.tagCacheWriteTimeouts24h).toBe(2);
    expect(body.tagCacheTimeouts24h).toBe(0);
    expect(JSON.stringify(body)).not.toContain("diagnostics/");
  });

  it("answers tagCacheWriteTimeouts24h null when there is no bucket or the list throws, and stays healthy (OPS-796)", async () => {
    mocks.heldBucket.mockResolvedValue(null);
    const none = await (await GET()).json();
    expect(none.tagCacheWriteTimeouts24h).toBeNull();
    mocks.heldBucket.mockResolvedValue({
      list: async () => {
        throw new Error("r2 down");
      },
    });
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).tagCacheWriteTimeouts24h).toBeNull();
  });

  it("answers heldLeads null when there is no bucket or the list throws, and stays healthy", async () => {
    mocks.heldBucket.mockResolvedValue(null);
    const none = await (await GET()).json();
    expect(none.heldLeads).toBeNull();
    expect(none.heldLeadsStale).toBeNull();
    mocks.heldBucket.mockResolvedValue({
      list: async () => {
        throw new Error("r2 down");
      },
    });
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).heldLeads).toBeNull();
  });

  it("is never cached and never indexed", async () => {
    const res = await GET();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("gives the database five seconds, no more", async () => {
    await GET();
    const signal = mocks.abortSignal.mock.calls[0]![0] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(DATABASE_TIMEOUT_MS).toBe(5000);
  });

  it("answers 503 with no detail when the database returns an error", async () => {
    mocks.abortSignal.mockResolvedValue({
      data: null,
      error: {
        code: "PGRST301",
        message: "JWT secret leaked-text https://project.supabase.co",
      },
    });
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(Object.keys(body).sort()).toEqual(FAILING_KEYS);
    expect(body).toMatchObject({
      ok: false,
      status: "unhealthy",
      failing: ["database"],
      databaseFailure: "pgrst",
    });
    expect(JSON.stringify(body)).not.toMatch(
      /leaked-text|supabase\.co|PGRST301/,
    );
    // Only the error code reaches the server log, never the message.
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      "leaked-text",
    );
  });

  it("answers 503 when the query throws or times out", async () => {
    mocks.abortSignal.mockRejectedValue(
      new Error("The operation was aborted due to timeout"),
    );
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("aborted");
    expect(body.databaseFailure).toBe("timeout");
  });

  it("answers 503 when no row comes back (a database with nothing published is not serving the site)", async () => {
    mocks.abortSignal.mockResolvedValue({ data: [], error: null });
    const res = await GET();
    expect(res.status).toBe(503);
    expect((await res.json()).databaseFailure).toBe("no row");
  });

  it("checks D1 with no Supabase key set when DATA_PROVIDER is d1 (MMG-17: isolated staging)", async () => {
    mocks.configured.mockReturnValue(false);
    vi.stubEnv("DATA_PROVIDER", "d1");
    try {
      const res = await GET();
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(mocks.from).toHaveBeenCalledWith("practice_areas");
      expect(body.ok).toBe(true);
      expect(body.db).toBe("d1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("answers 503 and never touches the database when it is not configured", async () => {
    mocks.configured.mockReturnValue(false);
    const res = await GET();
    expect(res.status).toBe(503);
    expect(mocks.from).not.toHaveBeenCalled();
    expect((await res.json()).databaseFailure).toBe("not configured");
  });

  // OPS-348: one case per class, each read in the body, and never any error text.
  const CASES: Array<[string, () => void, string]> = [
    [
      "a timeout the client words as an error",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "TimeoutError: signal timed out", code: "" },
          status: 0,
        }),
      "timeout",
    ],
    [
      "a thrown fetch failure",
      () => mocks.abortSignal.mockRejectedValue(new TypeError("fetch failed")),
      "network",
    ],
    [
      "a failed request with status 0",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "TypeError: fetch failed", code: "" },
          status: 0,
        }),
      "network",
    ],
    [
      "a 401 from the gateway",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "No API key found in request", code: "" },
          status: 401,
        }),
      "http 401",
    ],
    [
      "a 402 (a restricted project)",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: {
            message: "project restricted https://x.supabase.co",
            code: "",
          },
          status: 402,
        }),
      "http 402",
    ],
    [
      "a 403",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "forbidden", code: "" },
          status: 403,
        }),
      "http 403",
    ],
    [
      "another 4xx",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "gone", code: "" },
          status: 410,
        }),
      "http 4xx",
    ],
    [
      "a 503",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "upstream", code: "" },
          status: 503,
        }),
      "http 5xx",
    ],
    [
      "a cancelled statement (SQLSTATE 57014)",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "canceling statement", code: "57014" },
          status: 500,
        }),
      "pg 57",
    ],
    [
      "too many connections (SQLSTATE 53300)",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "too many connections", code: "53300" },
          status: 500,
        }),
      "pg 53",
    ],
    [
      "a PostgREST code",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "JWT expired", code: "PGRST301" },
          status: 401,
        }),
      "pgrst",
    ],
    [
      "an error with nothing the list knows",
      () =>
        mocks.abortSignal.mockResolvedValue({
          data: null,
          error: { message: "odd", code: "" },
          status: 200,
        }),
      "other",
    ],
  ];
  it.each(CASES)("reads the class of %s", async (_name, arrange, expected) => {
    arrange();
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.databaseFailure).toBe(expected);
    expect(Object.keys(body).sort()).toEqual(FAILING_KEYS);
    expect(JSON.stringify(body)).not.toMatch(
      /supabase\.co|No API key|restricted|upstream|canceling|JWT|fetch failed/,
    );
  });

  it("classifies from a fixed list in the monitor's alphabet", () => {
    for (const [, , expected] of CASES) {
      expect(expected).toMatch(/^[A-Za-z0-9 /_?=.,:()'-]{1,30}$/);
    }
    expect(classifyDatabaseFailure({})).toBe("other");
    expect(
      classifyDatabaseFailure({ error: { code: "ab" }, status: "500" }),
    ).toBe("other");
  });

  it("reads the counts for this environment through error_counts_recent, with the anon client", async () => {
    await GET();
    expect(mocks.rpc).toHaveBeenCalledWith("error_counts_recent", {
      p_env: "production",
    });
    const signal = mocks.rpcAbortSignal.mock.calls[0]![0] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("shows zero as a number, not as null", async () => {
    mocks.rpcAbortSignal.mockResolvedValue({
      data: [{ errors24h: 0, errors3h: 0 }],
      error: null,
    });
    const body = await (await GET()).json();
    expect(body.errors24h).toBe(0);
    expect(body.errors3h).toBe(0);
  });

  it("gives null for both counts, and stays 200 healthy, when the function does not exist yet", async () => {
    mocks.rpcAbortSignal.mockResolvedValue({
      data: null,
      error: {
        code: "PGRST202",
        message: "Could not find the function public.error_counts_recent",
      },
    });
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      status: "healthy",
      failing: [],
      errors24h: null,
      errors3h: null,
    });
    expect(Object.keys(body).sort()).toEqual(HEALTHY_KEYS);
    expect(JSON.stringify(body)).not.toContain("Could not find");
    // Only the code reaches the log.
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      "Could not find",
    );
  });

  it("gives null when the read throws or times out, and when the answer is not two whole numbers", async () => {
    mocks.rpcAbortSignal.mockRejectedValue(new Error("timeout"));
    expect((await (await GET()).json()).errors3h).toBeNull();
    for (const data of [
      [],
      null,
      [{ errors24h: "4", errors3h: 1 }],
      [{ errors24h: 4 }],
      [{ errors24h: -1, errors3h: 0 }],
      [{ errors24h: 1.5, errors3h: 0 }],
    ]) {
      mocks.rpcAbortSignal.mockResolvedValue({ data, error: null });
      const body = await (await GET()).json();
      expect(body.errors24h, JSON.stringify(data)).toBeNull();
      expect(body.errors3h, JSON.stringify(data)).toBeNull();
    }
  });

  it("a huge count does not make the answer unhealthy", async () => {
    mocks.rpcAbortSignal.mockResolvedValue({
      data: [{ errors24h: 2_000_000, errors3h: 900_000 }],
      error: null,
    });
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, status: "healthy", failing: [] });
    expect(body.errors3h).toBe(900_000);
  });

  it("a failing database stays 503 whatever the counts say", async () => {
    mocks.abortSignal.mockResolvedValue({ data: [], error: null });
    const res = await GET();
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.failing).toEqual(["database"]);
    expect(body.databaseFailure).toBe("no row");
    expect(body.errors3h).toBe(1);
  });

  it("never reads the counts when the database is not configured", async () => {
    mocks.configured.mockReturnValue(false);
    const body = await (await GET()).json();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(body.errors24h).toBeNull();
    expect(body.errors3h).toBeNull();
  });

  it("exports GET only, so every other method answers 405", () => {
    expect(
      Object.keys(routeModule).filter((k) =>
        ["POST", "PUT", "PATCH", "DELETE"].includes(k),
      ),
    ).toEqual([]);
    expect(routeModule.dynamic).toBe("force-dynamic");
    expect(routeModule.runtime).toBe("nodejs");
  });
});
