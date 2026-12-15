import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  colors,
  cssVariables,
  minRatio,
  pairings,
  retiredControlEdges,
  retiredTextShades,
  type ColorName,
} from "./tokens";

// OPS-640. WCAG 2.2 AA: 1.4.3 (text 4.5 to 1, large text 3 to 1) and
// 1.4.11 (control edges and focus rings 3 to 1), by the WCAG relative luminance formula.

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a six digit hex colour: ${hex}`);
  const n = parseInt(m[1], 16);
  return (
    0.2126 * channel((n >> 16) & 255) +
    0.7152 * channel((n >> 8) & 255) +
    0.0722 * channel(n & 255)
  );
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const light: ColorName[] = ["ivory", "card"];

describe("brand kit contrast (WCAG 2.2 AA)", () => {
  it("computes the formula correctly on known pairs", () => {
    expect(round2(contrast("#000000", "#ffffff"))).toBe(21);
    expect(round2(contrast("#777777", "#ffffff"))).toBe(4.48);
  });

  for (const p of pairings) {
    const label = `${p.fg} on ${p.bg} (${p.kind}): ${p.use}`;
    it(`reaches its minimum: ${label}`, () => {
      const ratio = contrast(colors[p.fg], colors[p.bg]);
      expect(ratio).toBeGreaterThanOrEqual(minRatio[p.kind]);
    });
    if (p.spec !== undefined) {
      it(`matches the figure in the OPS-639 spec: ${label}`, () => {
        expect(round2(contrast(colors[p.fg], colors[p.bg]))).toBe(p.spec);
      });
    }
  }

  it("lists the retired text shades and finds each below 4.5 as text on at least one light ground", () => {
    for (const shade of retiredTextShades) {
      const worst = Math.min(...light.map((bg) => contrast(shade, colors[bg])));
      expect(worst, shade).toBeLessThan(minRatio.text);
    }
  });

  it("fails #9a7330 on card, #a8813f on ivory and on card, #c9a35a on ivory (the audit's figures)", () => {
    expect(contrast("#9a7330", colors.card)).toBeLessThan(4.5);
    expect(contrast("#a8813f", colors.ivory)).toBeLessThan(4.5);
    expect(contrast("#a8813f", colors.card)).toBeLessThan(4.5);
    expect(contrast("#c9a35a", colors.ivory)).toBeLessThan(3);
  });

  it("fails the retired control edges on card and on ivory", () => {
    for (const edge of retiredControlEdges) {
      expect(contrast(edge, colors.card), `${edge} on card`).toBeLessThan(
        minRatio["control edge"],
      );
      expect(contrast(edge, colors.ivory), `${edge} on ivory`).toBeLessThan(
        minRatio["control edge"],
      );
    }
  });

  it("would fail if a token were set to a retired shade", () => {
    expect(contrast("#a8813f", colors.ivory)).toBeLessThan(minRatio.text); // bronze on ivory
    expect(contrast("#e0d2b4", colors.card)).toBeLessThan(
      minRatio["control edge"],
    ); // field border on card
  });

  it("never lists gold on a light ground", () => {
    for (const p of pairings) {
      if (p.fg === "gold") expect(light).not.toContain(p.bg);
    }
  });
});

describe("tokens.css matches tokens.ts", () => {
  const css = readFileSync("src/components/v3/tokens.css", "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  const block = css.slice(css.indexOf(".theme-v3 {"));
  const found = new Map<string, string>();
  for (const m of block.matchAll(/^\s*(--mmg-[a-z0-9-]+):\s*(.+?);\s*$/gm))
    found.set(m[1], m[2]);

  it("holds every token with the same value and nothing else", () => {
    const want = cssVariables();
    expect(Object.fromEntries(found)).toEqual(want);
  });

  it("is scoped to .theme-v3 only", () => {
    const selectors = [
      ...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/^([^\s{][^{]*)\{/gm),
    ].map((m) => m[1].trim());
    expect(selectors).toEqual([".theme-v3"]);
  });
});
