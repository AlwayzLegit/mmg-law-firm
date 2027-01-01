import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(admin)/admin/settings/actions", () => ({
  setPassword: async () => ({ ok: true }),
  emailOwnPasswordLink: async () => ({ ok: true }),
  signOutOtherDevices: async () => ({ ok: true }),
}));

import SecurityCard from "@/app/(admin)/admin/settings/security-card";
import PasswordForm from "./password-form";

const names = (html: string) =>
  [...html.matchAll(/<input[^>]*name="([^"]+)"/g)].map((m) => m[1]);

describe("the password forms", () => {
  it("set-up and reset ask for the new password only", () => {
    expect(names(renderToStaticMarkup(createElement(PasswordForm)))).toEqual(["password", "confirm"]);
  });

  it("Settings asks for the current password first, and offers a reset link", () => {
    const html = renderToStaticMarkup(createElement(SecurityCard, { password: "current" }));
    expect(names(html)).toEqual(["current", "password", "confirm"]);
    expect(html).toContain("Email me a reset link");
  });

  it("an admin with no password gets a link by email, and no form that would be refused", () => {
    const html = renderToStaticMarkup(createElement(SecurityCard, { password: "by-link" }));
    expect(names(html)).toEqual([]);
    expect(html).toContain("Email me a link");
  });
});
