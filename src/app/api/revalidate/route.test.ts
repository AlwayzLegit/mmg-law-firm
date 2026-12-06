import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  path: vi.fn(),
  tag: vi.fn(),
  env: { REVALIDATE_SECRET: "unit-test-secret" },
}));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.path, revalidateTag: mocks.tag }));
vi.mock("@/lib/supabase/admin", () => ({ getServiceSupabase: vi.fn() }));
import { POST } from "./route";

function req(headers: Record<string, string> = {}, query = "", body: unknown = { paths: ["/blog"] }) {
  return new NextRequest(`https://example.test/api/revalidate${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

afterEach(() => {
  vi.clearAllMocks();
  mocks.env.REVALIDATE_SECRET = "unit-test-secret";
});

// Audit MMG-M16.
describe("POST /api/revalidate", () => {
  it("revalidates with the secret in the header", async () => {
    const res = await POST(req({ "x-revalidate-secret": "unit-test-secret" }, "", { paths: ["/blog", "no-slash"], tags: ["posts"] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revalidatedPaths: ["/blog"], revalidatedTags: ["posts"] });
    expect(mocks.path).toHaveBeenCalledWith("/blog");
    expect(mocks.tag).toHaveBeenCalledWith("posts", "max");
  });

  it("no longer accepts the secret in the query string", async () => {
    const res = await POST(req({}, "?secret=unit-test-secret"));
    expect(res.status).toBe(401);
    expect(mocks.path).not.toHaveBeenCalled();
  });

  it("refuses a wrong, a shorter, a longer and a missing secret", async () => {
    for (const value of ["wrong-test-secret", "unit", "unit-test-secret-and-more", ""]) {
      const res = await POST(req(value ? { "x-revalidate-secret": value } : {}));
      expect(res.status).toBe(401);
    }
    expect(mocks.path).not.toHaveBeenCalled();
  });

  it("refuses everything while no secret is configured", async () => {
    mocks.env.REVALIDATE_SECRET = "";
    const res = await POST(req({ "x-revalidate-secret": "" }));
    expect(res.status).toBe(401);
    const res2 = await POST(req({ "x-revalidate-secret": "anything" }));
    expect(res2.status).toBe(401);
  });

  it("answers 400 to a body that is not JSON, after the secret passed", async () => {
    const res = await POST(req({ "x-revalidate-secret": "unit-test-secret" }, "", "{"));
    expect(res.status).toBe(400);
  });
});
