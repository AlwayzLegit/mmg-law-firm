import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// OPS-690: the generated v3 pages use the kit's bronze for text accents and
// buttons on light grounds, not the retired gold shades. tools/v3-design/
// kit-colors.mjs does that after every convert.mjs run. If this test fails
// after a regeneration, run `node tools/v3-design/kit-colors.mjs` (see
// tools/v3-design/README.md).
//
// Backgrounds, borders and strokes in #a8813f, #c9a35a and #9a7330 are
// decoration, not text, and stay.
const PAGES = "src/components/v3/pages";
const CSS = "src/components/v3/v3-generated.css";

// No page is an exception: slice 3 (OPS-691) moved home.tsx onto the kit.
const EXCEPTIONS = new Set<string>();

const pageFiles = readdirSync(PAGES).filter(
  (f) => f.endsWith(".tsx") && !EXCEPTIONS.has(f),
);

const RETIRED_TEXT =
  /(?:color|accentColor|textDecorationColor)\s*:\s*["'](?:#9a7330|#a8813f|#c9a35a)["']/gi;
const OLD_BUTTON = /#86662f/gi;

describe("v3 pages use the kit's bronze (OPS-690)", () => {
  const rerun =
    "OPS-690: run node tools/v3-design/kit-colors.mjs after convert.mjs";

  it("finds the generated pages", () => {
    expect(pageFiles.length).toBeGreaterThan(40);
    expect(pageFiles).toContain("home.tsx");
  });

  it.each(pageFiles)("%s holds no retired gold text shade", (file) => {
    const source = readFileSync(join(PAGES, file), "utf8");
    expect(source.match(RETIRED_TEXT) ?? [], rerun).toEqual([]);
  });

  it.each(pageFiles)("%s holds no old gold button (#86662f)", (file) => {
    const source = readFileSync(join(PAGES, file), "utf8");
    expect(source.match(OLD_BUTTON) ?? [], rerun).toEqual([]);
  });

  it("v3-generated.css holds no old gold hover (#755829)", () => {
    expect(readFileSync(CSS, "utf8").match(/#755829/gi) ?? [], rerun).toEqual(
      [],
    );
  });

  it("no page is an exception", () => {
    expect([...EXCEPTIONS]).toEqual([]);
  });

  // OPS-691: home.tsx holds no hex colour but the #000 stops of the three photo
  // masks (masks, not shown colours).
  it("home.tsx holds only the six #000 mask stops as hex colours", () => {
    const source = readFileSync(join(PAGES, "home.tsx"), "utf8");
    const hex = source.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
    expect(hex.length).toBe(6);
    expect(new Set(hex.map((h) => h.toLowerCase()))).toEqual(new Set(["#000"]));
  });
});
