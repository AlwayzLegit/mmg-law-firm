import { describe, expect, it } from "vitest";

import { keyFromPath } from "@/lib/storage/key";

describe("keyFromPath", () => {
  it("reads a flat key and a prefixed key, decoded once", () => {
    expect(keyFromPath("/media/hero.webp")).toBe("hero.webp");
    expect(keyFromPath("/media/attorney-headshots/mihran/123.jpg")).toBe(
      "attorney-headshots/mihran/123.jpg",
    );
    expect(keyFromPath("/media/a%20b%2520c.png")).toBe("a b%20c.png");
  });

  it("refuses dot segments, empty segments, backslashes and a bad escape", () => {
    for (const p of [
      "/media/",
      "/media/..",
      "/media/a/../b.png",
      "/media/%2e%2e/b.png",
      "/media/a//b.png",
      "/media/a%5Cb.png",
      "/media/a%2Fb.png",
      "/media/%E0%A4%A",
      "/other/a.png",
    ]) {
      expect(keyFromPath(p), p).toBeNull();
    }
  });
});
