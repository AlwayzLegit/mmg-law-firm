/**
 * Font allow list (OPS-642, spec on OPS-639): no new font file and no new font
 * request on the public site beyond today's set. It stands for the speed budget
 * on fonts (web.dev: fewer font requests). The admin's two fonts are in the
 * same root document; the allow list is today's whole set, so a new family or
 * file fails here and is decided on purpose.
 *
 * Today's set: Inter, Fraunces, Lato and Libre Baskerville through
 * next/font/google, and one self-hosted file, the Armenian serif, preloaded by
 * hand in the /hy layout (which says why it is not next/font).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const rel = (f: string) => relative(ROOT, f).split(sep).join("/");
const srcFiles = walk(join(ROOT, "src"))
  .map(rel)
  .filter((f) => /\.(ts|tsx|css|mjs|js)$/.test(f))
  // Tests name the fonts they guard; the rule is about the app's own code.
  .filter((f) => !/\.test\.tsx?$/.test(f));

describe("fonts allow list", () => {
  it("the families imported from next/font/google are exactly Inter, Fraunces, Lato and Libre_Baskerville", () => {
    const names = new Set<string>();
    for (const f of srcFiles) {
      const text = readFileSync(join(ROOT, f), "utf8");
      for (const m of text.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*["']next\/font\/google["']/g,
      )) {
        for (const n of m[1].split(",")) {
          const name = n.trim().split(/\s+as\s+/)[0];
          if (name) names.add(name);
        }
      }
    }
    expect([...names].sort()).toEqual([
      "Fraunces",
      "Inter",
      "Lato",
      "Libre_Baskerville",
    ]);
  });

  it("nothing in src imports next/font/local", () => {
    const hits = srcFiles.filter((f) =>
      /next\/font\/local/.test(readFileSync(join(ROOT, f), "utf8")),
    );
    expect(hits).toEqual([]);
  });

  it("the font files under public/ are exactly the one Armenian file", () => {
    const fonts = walk(join(ROOT, "public"))
      .map(rel)
      .filter((f) => /\.(woff2?|ttf|otf)$/i.test(f))
      .sort();
    expect(fonts).toEqual([
      "public/fonts/noto-serif-armenian-armenian-wght-normal.woff2",
    ]);
  });

  it("no source file requests a font host by hand", () => {
    const hits = srcFiles.filter((f) => {
      const text = readFileSync(join(ROOT, f), "utf8");
      return (
        text.includes("fonts.googleapis.com") ||
        text.includes("fonts.gstatic.com")
      );
    });
    expect(hits).toEqual([]);
  });
});
