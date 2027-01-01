import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  signOut: vi.fn(),
  audit: vi.fn(),
  redirect: vi.fn(),
  order: [] as string[],
}));
vi.mock("@/lib/auth/session", () => ({
  getSessionUser: mocks.user,
  signOut: mocks.signOut,
}));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

import { signOutAction } from "./sign-out";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.order.length = 0;
  mocks.signOut.mockImplementation(
    async () => void mocks.order.push("sign-out"),
  );
});

describe("signOutAction", () => {
  it("reads who it is, ends the session, logs it and goes to /login", async () => {
    mocks.user.mockImplementation(async () => {
      mocks.order.push("read");
      return { id: "u1", email: "a@example.com" };
    });
    await signOutAction();
    expect(mocks.order).toEqual(["read", "sign-out"]);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledWith({
      actor_id: "u1",
      entity: "admin_profiles",
      entity_id: "u1",
      action: "sign_out",
    });
    expect(mocks.redirect).toHaveBeenCalledWith("/login");
  });

  it("logs nothing when nobody is signed in", async () => {
    mocks.user.mockResolvedValue(null);
    await signOutAction();
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.redirect).toHaveBeenCalledWith("/login");
  });

  it("still signs out when the session can't be read", async () => {
    mocks.user.mockRejectedValue(new Error("database down"));
    await signOutAction();
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.redirect).toHaveBeenCalledWith("/login");
  });
});
