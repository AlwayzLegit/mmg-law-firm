import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  provider: vi.fn(),
  verify: vi.fn(),
  reset: vi.fn(),
  audit: vi.fn(),
  verifyOtp: vi.fn(),
}));
vi.mock("@/lib/auth/provider", () => ({ authProvider: mocks.provider }));
vi.mock("@/lib/auth/session", () => ({
  verifyBetterLinkUser: mocks.verify,
  openBetterReset: mocks.reset,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => ({ auth: { verifyOtp: mocks.verifyOtp } }),
}));

import { GET } from "./route";

const TOKEN = "t".repeat(43);
const call = (qs: string) =>
  GET(new NextRequest(`https://site.test/auth/callback?${qs}`));
const where = (res: Response) => {
  const u = new URL(res.headers.get("location")!);
  return u.pathname + u.search;
};

afterEach(() => vi.clearAllMocks());

// OPS-813: the sign-in link is a fourth link type, on Better Auth only.
describe("GET /auth/callback with a sign-in link", () => {
  it("opens the session, goes to /admin and audits the sign-in (never the token)", async () => {
    mocks.provider.mockReturnValue("better-auth");
    mocks.verify.mockResolvedValue("u1");
    const res = await call(`token=${TOKEN}&type=signin&next=%2Fadmin`);
    expect(mocks.verify).toHaveBeenCalledWith(TOKEN, "signin");
    expect(where(res)).toBe("/admin");
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    const entry = mocks.audit.mock.calls[0][0];
    expect(entry).toMatchObject({ actor_id: "u1", action: "signin_link_used" });
    expect(JSON.stringify(entry)).not.toContain(TOKEN);
  });

  it("sends an expired or used link back to /login and audits nothing", async () => {
    mocks.provider.mockReturnValue("better-auth");
    mocks.verify.mockResolvedValue(null);
    const res = await call(`token=${TOKEN}&type=signin&next=%2Fadmin`);
    expect(where(res)).toBe("/login?error=signin-link");
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("keeps the reset offer for a refused invite or reset link", async () => {
    mocks.provider.mockReturnValue("better-auth");
    mocks.verify.mockResolvedValue(null);
    mocks.reset.mockResolvedValue(null);
    for (const type of ["invite", "recovery", "magiclink"]) {
      expect(where(await call(`token=${TOKEN}&type=${type}`))).toBe(
        "/login?error=auth-failed",
      );
    }
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("audits a used invite, first or resent, as an invite (never the token)", async () => {
    mocks.provider.mockReturnValue("better-auth");
    mocks.verify.mockResolvedValue("u1");
    for (const type of ["invite", "magiclink"]) {
      mocks.audit.mockClear();
      expect(
        where(await call(`token=${TOKEN}&type=${type}&next=%2Fonboarding`)),
      ).toBe("/onboarding");
      expect(mocks.audit).toHaveBeenCalledTimes(1);
      const entry = mocks.audit.mock.calls[0][0];
      expect(entry).toMatchObject({ actor_id: "u1", action: "invite_link_used" });
      expect(JSON.stringify(entry)).not.toContain(TOKEN);
    }
  });

  it("a reset link opens no session: a ticket cookie for /reset-password only, and a log line", async () => {
    mocks.provider.mockReturnValue("better-auth");
    mocks.reset.mockResolvedValue({ userId: "u1", ticket: "the-ticket" });
    // Whatever `next` says, a reset link leads to one page.
    const res = await call(`token=${TOKEN}&type=recovery&next=%2Fadmin`);
    expect(where(res)).toBe("/reset-password");
    expect(mocks.reset).toHaveBeenCalledWith(TOKEN);
    expect(mocks.verify).not.toHaveBeenCalled();
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^mmg-reset=the-ticket; Path=\/reset-password;/);
    expect(cookies[0]).toMatch(/HttpOnly/);
    expect(cookies[0]).toMatch(/SameSite=lax/i);
    const entry = mocks.audit.mock.calls[0][0];
    expect(entry).toMatchObject({ actor_id: "u1", action: "reset_link_used" });
    expect(JSON.stringify(entry)).not.toMatch(/the-ticket|tttt/);
  });

  it("refuses the type on the Supabase path, where no sign-in link exists", async () => {
    mocks.provider.mockReturnValue("supabase");
    const res = await call(`token_hash=${TOKEN}&type=signin&next=%2Fadmin`);
    expect(where(res)).toBe("/login?error=missing-code");
    expect(mocks.verifyOtp).not.toHaveBeenCalled();
  });

  it("refuses an unknown type on Better Auth", async () => {
    mocks.provider.mockReturnValue("better-auth");
    const res = await call(`token=${TOKEN}&type=email_change&next=%2Fadmin`);
    expect(where(res)).toBe("/login?error=missing-code");
    expect(mocks.verify).not.toHaveBeenCalled();
  });
});
