import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// OPS-707: two legibility fixes for the generated v3 pages live in v3.css, not
// in the page files, because a regeneration overwrites the page files. They
// match the inline style text the pages are rendered with. If this test fails
// after a regeneration, a page changed the text the rules match: change the
// rule (see the OPS-707 block at the end of v3.css), never the test's numbers.
const CSS = readFileSync("src/components/v3/v3.css", "utf8");
const PAGES = "src/components/v3/pages";
const pageFiles = readdirSync(PAGES).filter((f) => f.endsWith(".tsx"));
const page = (f: string) => readFileSync(join(PAGES, f), "utf8");

const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const block = flat(CSS.slice(CSS.indexOf("OPS-707")));

function luminance([r, g, b]: number[]) {
  const [R, G, B] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}
const rgb = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const contrast = (a: number[], b: number[]) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe("the letter-spaced eyebrow may wrap (OPS-707, rule a)", () => {
  it("holds the rule, in both forms of the style text", () => {
    expect(block).toContain(
      '.v3-page p:is([style*="letter-spacing:.2"], [style*="letter-spacing: 0.2"]):is([style*="white-space:nowrap"], [style*="white-space: nowrap"]) { white-space: normal !important; }',
    );
  });

  it("matches exactly the five letter-spaced nowrap eyebrows: car 4, intersection 1", () => {
    const found: string[] = [];
    for (const f of pageFiles) {
      for (const m of page(f).matchAll(/<p style=\{\{([^{}]*)\}\}>([^<]*)</g)) {
        const style = m[1];
        if (
          /letterSpacing:"\.2/.test(style) &&
          /whiteSpace:"nowrap"/.test(style)
        ) {
          found.push(`${f}: ${m[2]}`);
        }
      }
    }
    expect(found.sort()).toEqual(
      [
        "car.tsx: CALIFORNIA CAR ACCIDENT GUIDE",
        "car.tsx: FREQUENTLY ASKED QUESTIONS",
        "car.tsx: GET THE SUPPORT YOU DESERVE",
        "car.tsx: WHAT TO DO AFTER A",
        "intersection.tsx: INTERSECTION EVIDENCE",
      ].sort(),
    );
  });
});

describe("the hub heroes keep their text readable on a phone (OPS-707, rule b)", () => {
  const veil = block.match(
    /@media \(max-width: 767px\) \{ \.v3-page :is\(\[style\*="linear-gradient\(90deg,rgba\(14,20,25,"\], \[style\*="linear-gradient\(90deg, rgba\(14, 20, 25,"\]\) \{ background: rgba\(14, 20, 25, ([0-9.]+)\) !important; \} \}/,
  );

  it("holds the veil rule below 768px, in both forms of the style text", () => {
    expect(veil).not.toBeNull();
  });

  it("is dark enough: gold, breadcrumb and body text over white keep 4.5:1", () => {
    const alpha = Number(veil?.[1]);
    expect(alpha).toBeGreaterThanOrEqual(0.75);
    // the veil over the brightest possible sky, white
    const ground = [14, 20, 25].map((c) => c * alpha + 255 * (1 - alpha));
    for (const text of ["#e8c37f", "#cfc6b4", "#f2f0e9"]) {
      expect(contrast(rgb(text), ground), text).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("matches exactly the car, motorcycle and truck heroes", () => {
    const withVeil = pageFiles.filter((f) =>
      page(f).includes("linear-gradient(90deg,rgba(14,20,25,"),
    );
    expect(withVeil.sort()).toEqual(["car.tsx", "moto.tsx", "truck.tsx"]);
    for (const f of withVeil) {
      expect(
        page(f).match(/linear-gradient\(90deg,rgba\(14,20,25,/g),
      ).toHaveLength(1);
    }
  });
});
