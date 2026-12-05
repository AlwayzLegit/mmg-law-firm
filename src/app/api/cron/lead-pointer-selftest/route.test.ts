import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deps: vi.fn(),
  rate: vi.fn(),
}));
vi.mock("@/lib/leads/pointer", async () => {
  const actual = await vi.importActual<typeof import("@/lib/leads/pointer")>(
    "@/lib/leads/pointer",
  );
  return { ...actual, realDeps: mocks.deps };
});
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rate }));

import { POST } from "./route";
import * as routeModule from "./route";

function deps(
  createLead: (input: unknown) => Promise<unknown>,
  rehearsal = true,
) {
  return {
    binding: { createLead, updateLead: vi.fn() },
    siteBase: "https://staging.mmg-lawfirm.com",
    rehearsal,
    record: vi.fn(),
  };
}

afterEach(() => vi.clearAllMocks());

describe("POST /api/cron/lead-pointer-selftest", () => {
  it("answers 404 where LEADS_REHEARSAL is not on (production)", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn(), false));
    const res = await POST();
    expect(res.status).toBe(404);
  });

  it("sends one rehearsal pointer and answers ok with the page id", async () => {
    const createLead = vi.fn(async () => ({ ok: true, pageId: "page-9" }));
    mocks.deps.mockReturnValue(deps(createLead));
    mocks.rate.mockResolvedValue({ allowed: true });
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pageId: "page-9" });
    expect(createLead).toHaveBeenCalledTimes(1);
    const input = (createLead.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect(input).toMatchObject({
      source: "Form",
      kind: "selftest",
      rehearsal: true,
    });
    expect(String(input.siteRef)).toMatch(/^selftest-[0-9a-f]{8}$/);
  });

  it("answers 429 over three an hour, 503 with no binding, 502 on a refusal or a throw", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn()));
    mocks.rate.mockResolvedValue({ allowed: false });
    expect((await POST()).status).toBe(429);

    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.deps.mockReturnValue({ ...deps(vi.fn()), binding: null });
    expect((await POST()).status).toBe(503);

    mocks.deps.mockReturnValue(
      deps(vi.fn(async () => ({ ok: false, reason: "bad" }))),
    );
    const refused = await POST();
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ ok: false, reason: "bad" });

    mocks.deps.mockReturnValue(
      deps(
        vi.fn(async () => {
          throw new Error("x");
        }),
      ),
    );
    expect((await POST()).status).toBe(502);
  });

  it("exports POST and route config only (no GET: other methods answer 405)", () => {
    expect(Object.keys(routeModule).sort()).toEqual([
      "POST",
      "dynamic",
      "runtime",
    ]);
  });
});
