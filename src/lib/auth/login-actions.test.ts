import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rate: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  profile: vi.fn(),
  provider: vi.fn(),
  better: vi.fn(),
  headers: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rate }));
vi.mock("@/lib/auth/provider", () => ({ authProvider: mocks.provider }));
vi.mock("@/lib/auth/session", () => ({
  signInWithBetterAuth: mocks.better,
  createBetterRecoveryLink: vi.fn(),
}));
vi.mock("@/lib/email/resend", () => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/seo/canonical", () => ({ siteUrl: (p: string) => `https://example.test${p}` }));
vi.mock("@/lib/supabase/server", () => ({
  getServerSupabase: async () => ({
    auth: { signInWithPassword: mocks.signIn, signOut: mocks.signOut },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getServiceSupabase: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: mocks.profile }) }),
    }),
  }),
}));
import { loginWithPassword } from "./login-actions";

const INPUT = { email: " Admin@Example.com ", password: "correct horse" };

function supabaseMode() {
  mocks.provider.mockReturnValue("supabase");
  mocks.headers.mockResolvedValue(new Headers({ "cf-connecting-ip": "198.51.100.7" }));
  mocks.rate.mockResolvedValue({ allowed: true });
  mocks.signIn.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
  mocks.profile.mockResolvedValue({ data: { user_id: "u1" } });
}

afterEach(() => vi.clearAllMocks());

// Audit MMG-M3: the Supabase sign-in had no limit of its own.
describe("loginWithPassword on the Supabase path", () => {
  it("counts one attempt per address and per client IP, then signs in", async () => {
    supabaseMode();
    const res = await loginWithPassword({ ...INPUT, next: "/admin/leads" });
    expect(res).toEqual({ ok: true, redirect: "/admin/leads" });
    expect(mocks.rate).toHaveBeenCalledTimes(2);
    expect(mocks.rate).toHaveBeenCalledWith("login:admin@example.com", 10);
    expect(mocks.rate).toHaveBeenCalledWith("login-ip:198.51.100.7", 30);
  });

  it("refuses before the password is checked when the address is over its window", async () => {
    supabaseMode();
    mocks.rate.mockImplementation(async (key: string) =>
      key.startsWith("login:") ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true },
    );
    const res = await loginWithPassword(INPUT);
    expect(res).toEqual({ ok: false, error: "Too many sign-in attempts. Try again later." });
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("refuses when the client IP is over its window", async () => {
    supabaseMode();
    mocks.rate.mockImplementation(async (key: string) =>
      key.startsWith("login-ip:") ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true },
    );
    const res = await loginWithPassword(INPUT);
    expect(res.ok).toBe(false);
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("still limits by address when the request headers cannot be read", async () => {
    supabaseMode();
    mocks.headers.mockRejectedValue(new Error("no request scope"));
    const res = await loginWithPassword(INPUT);
    expect(res.ok).toBe(true);
    expect(mocks.rate).toHaveBeenCalledWith("login:admin@example.com", 10);
    expect(mocks.rate).toHaveBeenCalledWith("login-ip:unknown", 30);
  });

  it("does not count an empty form", async () => {
    supabaseMode();
    const res = await loginWithPassword({ email: "not-an-email", password: "" });
    expect(res.ok).toBe(false);
    expect(mocks.rate).not.toHaveBeenCalled();
  });

  it("a wrong password is still the same plain answer", async () => {
    supabaseMode();
    mocks.signIn.mockResolvedValue({ data: { user: null }, error: { message: "Invalid login credentials" } });
    expect(await loginWithPassword(INPUT)).toEqual({ ok: false, error: "Incorrect email or password." });
  });
});

describe("loginWithPassword on the Better Auth path", () => {
  it("leaves the limit to Better Auth's own hook and does not count twice", async () => {
    mocks.provider.mockReturnValue("better-auth");
    mocks.better.mockResolvedValue({ ok: true, userId: "u1" });
    const res = await loginWithPassword(INPUT);
    expect(res).toEqual({ ok: true, redirect: "/admin" });
    expect(mocks.rate).not.toHaveBeenCalled();
    expect(mocks.signIn).not.toHaveBeenCalled();
  });
});
