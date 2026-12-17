import { beforeEach, describe, expect, it, vi } from "vitest";

// OPS-495: the reset page renders per request. A build with no AUTH_PROVIDER
// (and, on staging, no Supabase keys) used to prerender its first redirect as a
// static 307 to /login, so every reset link ended in a /login <-> /admin loop.

const calls: string[] = [];
vi.mock("next/server", () => ({ connection: async () => { calls.push("connection"); } }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    calls.push(`redirect:${to}`);
    throw new Error(`redirect:${to}`);
  },
}));
vi.mock("@/components/admin/auth-card", () => ({ default: () => null }));
vi.mock("@/components/admin/password-form", () => ({ default: () => null }));

let configured = false;
let user: { id: string; email: string | null } | null = null;
vi.mock("@/lib/supabase/server", () => ({ isSupabaseConfigured: () => configured }));
vi.mock("@/lib/auth/session", () => ({ getSessionUser: async () => user }));

import ResetPasswordPage from "./page";

const saved = process.env.AUTH_PROVIDER;

beforeEach(() => {
  calls.length = 0;
  configured = false;
  user = null;
  if (saved === undefined) delete process.env.AUTH_PROVIDER;
  else process.env.AUTH_PROVIDER = saved;
});

describe("/reset-password", () => {
  it("asks for a per-request render before the build-time redirect", async () => {
    delete process.env.AUTH_PROVIDER;
    await expect(ResetPasswordPage()).rejects.toThrow("redirect:/login");
    expect(calls).toEqual(["connection", "redirect:/login"]);
  });

  it("shows the form to a Better Auth session", async () => {
    process.env.AUTH_PROVIDER = "better-auth";
    user = { id: "u1", email: "anna@example.test" };
    await expect(ResetPasswordPage()).resolves.toBeTruthy();
    expect(calls).toEqual(["connection"]);
  });

  it("sends a spent link back to /login with the expired notice", async () => {
    process.env.AUTH_PROVIDER = "better-auth";
    await expect(ResetPasswordPage()).rejects.toThrow("redirect:/login?error=auth-failed");
  });
});
