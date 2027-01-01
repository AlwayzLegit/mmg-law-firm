import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  provider: vi.fn(),
  save: vi.fn(),
  signOut: vi.fn(),
  audit: vi.fn(),
  update: vi.fn(),
  set: vi.fn(),
  ticket: { value: undefined as string | undefined },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) =>
      n === "mmg-reset" && mocks.ticket.value ? { value: mocks.ticket.value } : undefined,
    set: mocks.set,
  }),
}));
vi.mock("@/lib/auth/provider", () => ({ authProvider: mocks.provider }));
vi.mock("@/lib/auth/session", () => ({
  savePasswordWithTicket: mocks.save,
  signOut: mocks.signOut,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/supabase/admin", () => ({
  getServiceSupabase: () => ({
    from: () => ({
      update: (v: unknown) => ({ eq: async (c: string, id: string) => mocks.update(v, c, id) }),
    }),
  }),
}));

import { saveResetPassword } from "./actions";

const form = (password: string, confirm = password) => {
  const fd = new FormData();
  fd.set("password", password);
  fd.set("confirm", confirm);
  return fd;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.provider.mockReturnValue("better-auth");
  mocks.ticket.value = "the-ticket";
  mocks.save.mockResolvedValue({ ok: true, userId: "u1" });
});

describe("saveResetPassword", () => {
  it("saves with the ticket, drops it, signs this browser out and logs it", async () => {
    expect(await saveResetPassword(form("a long password"))).toEqual({ ok: true });
    expect(mocks.save).toHaveBeenCalledWith("the-ticket", "a long password");
    expect(mocks.set.mock.calls[0][0]).toMatchObject({ name: "mmg-reset", value: "saved", maxAge: 60, path: "/reset-password" });
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith({ password_set: true }, "user_id", "u1");
    const entry = mocks.audit.mock.calls[0][0];
    expect(entry).toMatchObject({ actor_id: "u1", action: "set_password", diff: { via: "reset_link" } });
    expect(JSON.stringify(entry)).not.toMatch(/the-ticket|a long password/);
  });

  it("a typing mistake does not use the ticket up", async () => {
    expect(await saveResetPassword(form("short"))).toEqual({ ok: false, error: "Use at least 10 characters" });
    expect(await saveResetPassword(form("a long password", "another one"))).toEqual({
      ok: false,
      error: "Passwords don't match.",
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("changes nothing without a ticket, with a spent one, or on the Supabase path", async () => {
    mocks.save.mockResolvedValue({ ok: false });
    expect((await saveResetPassword(form("a long password"))).ok).toBe(false);
    mocks.ticket.value = undefined;
    expect((await saveResetPassword(form("a long password"))).ok).toBe(false);
    mocks.ticket.value = "the-ticket";
    mocks.provider.mockReturnValue("supabase");
    expect((await saveResetPassword(form("a long password"))).ok).toBe(false);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.signOut).not.toHaveBeenCalled();
  });
});
