import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  replay: vi.fn(),
  notify: vi.fn(),
  bucket: vi.fn(),
  db: { from: vi.fn() },
}));
vi.mock("@/lib/env", () => ({ env: { CRON_SECRET: "unit-test-secret" } }));
vi.mock("@/lib/leads/held-bucket", () => ({ getHeldBucket: mocks.bucket }));
vi.mock("@/lib/supabase/admin", () => ({ getServiceSupabase: () => mocks.db }));
vi.mock("@/lib/leads/replay-notify", () => ({ notifyReplayed: mocks.notify }));
vi.mock("@/lib/leads/replay-held", async (orig) => ({
  ...(await orig<typeof import("@/lib/leads/replay-held")>()),
  replayHeld: mocks.replay,
}));
import { GET, POST } from "./route";

const COUNTS = {
  listed: 2,
  valid: 1,
  inserted: 1,
  duplicate: 0,
  invalid: 1,
  test: 0,
  spam: 0,
  kept: 0,
  wouldInsert: 0,
};

function req(
  query = "",
  auth: string | null = "Bearer unit-test-secret",
  method = "POST",
) {
  return new NextRequest(
    `https://example.test/api/cron/replay-held-leads${query}`,
    {
      method,
      headers: auth ? { authorization: auth } : {},
    },
  );
}

describe("/api/cron/replay-held-leads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.bucket.mockResolvedValue({
      list: vi.fn(),
      get: vi.fn(),
      delete: vi.fn(),
    });
    mocks.replay.mockResolvedValue({
      ok: true,
      counts: COUNTS,
      inserted: [{ id: "lead-1" }],
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("answers 401 without the bearer and 401 with a wrong one, and does nothing", async () => {
    expect((await POST(req("", null))).status).toBe(401);
    expect((await POST(req("", "Bearer nope"))).status).toBe(401);
    expect(mocks.replay).not.toHaveBeenCalled();
  });

  it("runs live by default, notifies the stored leads and answers counts only", async () => {
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(mocks.replay).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "live" }),
    );
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      mode: "live",
      listed: 2,
      inserted: 1,
      invalid: 1,
    });
    expect(JSON.stringify(body)).not.toContain("lead-1");
  });

  it("passes dry=1 and selftest=1 through and never notifies in them", async () => {
    await POST(req("?dry=1"));
    expect(mocks.replay).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "dry" }),
    );
    await GET(req("?selftest=1", "Bearer unit-test-secret", "GET"));
    expect(mocks.replay).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "selftest" }),
    );
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("answers 503 no-bucket when the bucket is not bound", async () => {
    mocks.bucket.mockResolvedValue(null);
    const res = await POST(req());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "no-bucket" });
    expect(mocks.replay).not.toHaveBeenCalled();
  });

  it("answers 500 with the counts so far when the database fails mid-batch", async () => {
    mocks.replay.mockResolvedValue({
      ok: false,
      error: "db-insert-failed",
      counts: COUNTS,
      inserted: [],
    });
    const res = await POST(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: "db-insert-failed",
      kept: 0,
    });
  });

  it("logs one fixed line of counts", async () => {
    await POST(req());
    expect(console.info).toHaveBeenCalledWith(
      expect.stringMatching(/^\[replay-held\] mode=live listed=2 inserted=1 /),
    );
  });
});
