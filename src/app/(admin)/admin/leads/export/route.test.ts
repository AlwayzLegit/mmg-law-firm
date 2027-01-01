import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  audit: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/lib/auth/require-admin", async (original) => ({
  ...(await original<typeof import("@/lib/auth/require-admin")>()),
  requireAdmin: mocks.requireAdmin,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => ({ from: mocks.from }),
}));

import { GET } from "./route";

const LEAD = { full_name: "Jane Q Client", phone: "+13105550100", status: "new" };

function as(role: string) {
  mocks.requireAdmin.mockResolvedValue({ user: { id: `${role}-1` }, profile: { role } });
}

describe("GET /admin/leads/export, who gets the file", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "order", "limit", "neq", "eq", "or", "not", "lte", "is"]) {
        chain[m] = () => chain;
      }
      chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: [LEAD], error: null });
      return chain;
    });
  });

  it.each(["owner", "staff"])("gives %s the file and logs it", async (role) => {
    as(role);
    const res = await GET(new Request("http://x/admin/leads/export"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("leads-");
    expect(await res.text()).toContain("Jane Q Client");
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });

  it.each(["", "?status=new", "?status=spam", "?due=1", "?assignee=me", "?q=jane"])(
    "gives intake a 403 and reads no lead (%s)",
    async (query) => {
      as("intake");
      const res = await GET(new Request(`http://x/admin/leads/export${query}`));
      expect(res.status).toBe(403);
      expect(res.headers.get("content-disposition")).toBeNull();
      expect(await res.text()).not.toContain("Jane");
      expect(mocks.from).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    },
  );

  it("gives a role it does not know no file", async () => {
    as("viewer");
    expect((await GET(new Request("http://x/admin/leads/export"))).status).toBe(403);
  });
});

describe("the leads page", () => {
  it("shows both file buttons only to an account that may download", () => {
    const src = readFileSync("src/app/(admin)/admin/leads/page.tsx", "utf8");
    const gate = src.indexOf("{mayDownload ? (");
    expect(gate).toBeGreaterThan(0);
    expect(src.indexOf("href={exportHref}")).toBeGreaterThan(gate);
    expect(src.indexOf('action="/admin/leads/ads-conversions"')).toBeGreaterThan(gate);
  });
});
