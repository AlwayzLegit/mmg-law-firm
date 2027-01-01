import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/auth/provider", () => ({ authProvider: () => "better-auth" }));
vi.mock("@/lib/auth/login-actions", () => ({
  loginWithPassword: vi.fn(),
  requestSignInLink: vi.fn(),
}));

import LoginPage from "./page";

const html = async (error?: string) =>
  renderToStaticMarkup(
    await LoginPage({ searchParams: Promise.resolve(error ? { error } : {}) }),
  );

describe("/login after a refused link", () => {
  it("offers a new sign-in link, not a password reset, for a refused sign-in link", async () => {
    const page = await html("signin-link");
    expect(page).toContain(
      "That sign-in link has expired or was already used.",
    );
    expect(page).toContain("Email me a sign-in link</button>");
    expect(page).not.toContain("Reset password");
  });

  it("still offers the reset for a refused invite or reset link", async () => {
    expect(await html("auth-failed")).toContain("Reset password");
  });

  it("shows no error on a plain visit", async () => {
    const page = await html();
    expect(page).not.toContain("has expired");
    expect(page).not.toContain("Reset password");
  });
});
