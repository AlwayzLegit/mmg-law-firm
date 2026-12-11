import { execSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const FILE = "noto-serif-armenian-armenian-wght-normal.woff2";

// next/font merges the font CSS of every root layout into one chunk, and its
// preload then landed on every route: 35 KB before first paint on the home
// page. The Armenian font is self-hosted and preloaded by hand, in the /hy
// layout only (OPS-590).
describe("Noto Serif Armenian is preloaded on /hy only (OPS-590)", () => {
  it("the shared armenian-font module is gone and nothing calls next/font for it", () => {
    expect(existsSync(join(ROOT, "src/components/intl/armenian-font.ts"))).toBe(
      false,
    );
    const hits = execSync(
      "grep -rlE 'Noto_Serif_Armenian|armenian-font\"' src || true",
      {
        cwd: ROOT,
        encoding: "utf8",
      },
    )
      .split("\n")
      .filter(Boolean)
      .filter((f) => !f.endsWith("armenian-font-scope.test.ts"));
    expect(hits).toEqual([]);
  });

  it("the hy layout preloads a font file that exists under public/fonts", () => {
    const layout = readFileSync(
      join(ROOT, "src/app/(intl)/hy/layout.tsx"),
      "utf8",
    );
    expect(layout).toContain('from "react-dom"');
    expect(layout).toContain("preload(ARMENIAN_FONT_URL");
    expect(layout).toContain(`/fonts/${FILE}`);
    const path = join(ROOT, "public/fonts", FILE);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).size).toBeGreaterThan(10_000);
    const licence = join(ROOT, "public/fonts/NotoSerifArmenian-OFL.txt");
    expect(readFileSync(licence, "utf8")).toContain("SIL Open Font License");
  });

  it("the other locale layouts and the English root never preload it", () => {
    for (const f of [
      "src/app/(intl)/ru/layout.tsx",
      "src/app/(intl)/es/layout.tsx",
      "src/components/layout/root-document.tsx",
      "src/components/intl/intl-root.tsx",
    ]) {
      const p = join(ROOT, f);
      if (!existsSync(p)) continue;
      expect(readFileSync(p, "utf8")).not.toContain(FILE);
    }
  });

  it("intl.css declares the family for Armenian only and points the variable at it under .lang-hy", () => {
    const css = readFileSync(
      join(ROOT, "src/components/intl/intl.css"),
      "utf8",
    );
    expect(css).toContain(`/fonts/${FILE}`);
    expect(css).toMatch(/unicode-range:[^;]*U\+530-58F/);
    expect(css).toMatch(
      /\.lang-hy\s*\{\s*--font-noto-armenian:\s*"Noto Serif Armenian";/,
    );
  });
});
