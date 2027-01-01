import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  audit: vi.fn(),
  changes: [] as unknown[],
  leads: [] as unknown[],
  inCalls: [] as Array<[string, unknown]>,
}));

vi.mock("@/lib/auth/require-admin", async (original) => ({
  ...(await original<typeof import("@/lib/auth/require-admin")>()),
  requireAdmin: mocks.requireAdmin,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => ({
    from(table: string) {
      const result = () => ({
        data: table === "audit_log" ? mocks.changes : mocks.leads,
        error: null,
      });
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "eq", "gte", "lt", "order", "limit", "not"]) {
        chain[m] = () => chain;
      }
      chain.in = (col: string, vals: unknown) => {
        if (table === "audit_log") mocks.inCalls.push([col, vals]);
        return chain;
      };
      chain.then = (resolve: (v: unknown) => unknown) => resolve(result());
      return chain;
    },
  }),
}));

import { GET } from "./route";

// A fixture lead with every personal field set: none may reach the file.
const PERSONAL = {
  full_name: "Jane Q Client",
  phone: "+13105550100",
  email: "jane@example.com",
  description: "Rear-ended on the 134",
};

describe("GET /admin/leads/ads-conversions (OPS-662)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.inCalls.length = 0;
    mocks.requireAdmin.mockResolvedValue({
      user: { id: "admin-1" },
      profile: { role: "staff" },
    });
    mocks.changes = [
      {
        entity_id: "lead-1",
        diff: { to: "signed" },
        ts: "2026-12-05T10:00:00.000Z",
      },
    ];
    mocks.leads = [
      {
        id: "lead-1",
        gclid: "Cj0-abc",
        status: "signed",
        merged_into: null,
        ...PERSONAL,
      },
    ];
  });

  it("is refused the way requireAdmin refuses a signed-out request", async () => {
    mocks.requireAdmin.mockRejectedValue(new Error("redirect"));
    await expect(
      GET(new Request("http://x/admin/leads/ads-conversions?month=2026-12")),
    ).rejects.toThrow("redirect");
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("gives an intake account a 403, no file and no audit row", async () => {
    mocks.requireAdmin.mockResolvedValue({
      user: { id: "intake-1" },
      profile: { role: "intake" },
    });
    const res = await GET(
      new Request("http://x/admin/leads/ads-conversions?month=2026-12"),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("content-disposition")).toBeNull();
    expect(await res.text()).not.toContain("Cj0-abc");
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("answers 400 for a bad month", async () => {
    const res = await GET(
      new Request("http://x/admin/leads/ads-conversions?month=2026-13"),
    );
    expect(res.status).toBe(400);
  });

  it("returns the three columns and no personal field", async () => {
    const res = await GET(
      new Request("http://x/admin/leads/ads-conversions?month=2026-12"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toContain(
      "mmg-google-ads-conversions-2026-12.csv",
    );
    const body = await res.text();
    expect(body).toBe(
      "Google Click ID,Conversion Name,Conversion Time\r\n" +
        "Cj0-abc,Signed case,2026-12-05 10:00:00+0000\r\n",
    );
    for (const value of Object.values(PERSONAL)) {
      expect(body).not.toContain(value);
    }
  });

  it("reads both status actions, so a bulk change from the leads table counts", async () => {
    await GET(
      new Request("http://x/admin/leads/ads-conversions?month=2026-12"),
    );
    expect(mocks.inCalls).toContainEqual([
      "action",
      ["status_change", "bulk_status_change"],
    ]);
  });

  it("logs the month and the row count, never a click id", async () => {
    await GET(
      new Request("http://x/admin/leads/ads-conversions?month=2026-12"),
    );
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    const entry = mocks.audit.mock.calls[0][0];
    expect(entry.action).toBe("ads_conversions_export");
    expect(entry.diff).toEqual({ month: "2026-12", rows: 1 });
    expect(JSON.stringify(entry)).not.toContain("Cj0-abc");
  });
});
