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
let ticket: string | undefined;
let live = false;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "mmg-reset" && ticket ? { value: ticket } : undefined) }),
}));
vi.mock("./actions", () => ({ saveResetPassword: async () => ({ ok: true }) }));
vi.mock("@/lib/auth/session", () => ({
  getSessionUser: async () => user,
  resetTicketIsLive: async () => live,
}));

import ResetPasswordPage from "./page";

const saved = process.env.AUTH_PROVIDER;

beforeEach(() => {
  calls.length = 0;
  configured = false;
  user = null;
  ticket = undefined;
  live = false;
  if (saved === undefined) delete process.env.AUTH_PROVIDER;
  else process.env.AUTH_PROVIDER = saved;
});

describe("/reset-password", () => {
  it("asks for a per-request render before the build-time redirect", async () => {
    delete process.env.AUTH_PROVIDER;
    await expect(ResetPasswordPage()).rejects.toThrow("redirect:/login");
    expect(calls).toEqual(["connection", "redirect:/login"]);
  });

  it("shows the form for a live reset ticket, with no session", async () => {
    process.env.AUTH_PROVIDER = "better-auth";
    ticket = "t";
    live = true;
    await expect(ResetPasswordPage()).resolves.toBeTruthy();
    expect(calls).toEqual(["connection"]);
  });

  it("does not open for a session alone: a change of password belongs in Settings", async () => {
    process.env.AUTH_PROVIDER = "better-auth";
    user = { id: "u1", email: "anna@example.test" };
    await expect(ResetPasswordPage()).rejects.toThrow("redirect:/login?error=auth-failed");
  });

  it("goes on to the sign-in page when the password has just been saved", async () => {
    process.env.AUTH_PROVIDER = "better-auth";
    ticket = "saved";
    await expect(ResetPasswordPage()).rejects.toThrow("redirect:/login?reset=1");
  });

  it("sends a spent link back to /login with the expired notice", async () => {
    process.env.AUTH_PROVIDER = "better-auth";
    ticket = "used";
    await expect(ResetPasswordPage()).rejects.toThrow("redirect:/login?error=auth-failed");
  });
});
