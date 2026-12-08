import { describe, expect, it } from "vitest";

import { safeNextPath } from "./safe-next";

// Audit MMG-L3: the next parameter keeps the admin on this site.
describe("safeNextPath", () => {
  it("keeps a path on this site, with its query", () => {
    expect(safeNextPath("/admin/leads")).toBe("/admin/leads");
    expect(safeNextPath("/reset-password?x=1")).toBe("/reset-password?x=1");
    expect(safeNextPath("/onboarding")).toBe("/onboarding");
  });

  it("falls back for anything that could leave the site", () => {
    for (const bad of [
      "//example.com",
      "/\\example.com",
      "/\\/example.com",
      "\\\\example.com",
      "/\t/example.com",
      "/\n/example.com",
      "https://example.com",
      "example.com",
      "",
      null,
      undefined,
    ]) {
      expect(safeNextPath(bad), JSON.stringify(bad)).toBe("/admin");
    }
  });

  it("takes another fallback", () => {
    expect(safeNextPath("//x", "/login")).toBe("/login");
  });
});
