import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: { CRON_SECRET: "unit-test-secret" } }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true }),
}));
vi.mock("@/lib/leads/path-test", () => ({ runLeadPathTest: mocks.run }));
import { POST } from "./route";

const RESULT = {
  at: "2026-12-21T16:41:00.000Z",
  ok: true,
  stages: { pointer: "ok", draft: "ok", email: "ok", alert: "ok" },
  reasons: {},
  devices: 2,
};

function req(auth: string | null = "Bearer unit-test-secret", body?: unknown) {
  return new NextRequest("https://example.test/api/cron/lead-path-test", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("/api/cron/lead-path-test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.run.mockResolvedValue(RESULT);
  });
  afterEach(() => vi.restoreAllMocks());

  it("answers 401 without the bearer or with a wrong one, and runs nothing", async () => {
    expect((await POST(req(null))).status).toBe(401);
    expect((await POST(req("Bearer nope"))).status).toBe(401);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("answers 200 with the result, and passes no off stage by default", async () => {
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(RESULT);
    expect(mocks.run).toHaveBeenCalledWith({ off: null });
  });

  it("passes the off stage from the body", async () => {
    await POST(req("Bearer unit-test-secret", { off: "draft" }));
    expect(mocks.run).toHaveBeenCalledWith({ off: "draft" });
  });
});
