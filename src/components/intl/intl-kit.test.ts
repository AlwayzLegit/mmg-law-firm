import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// OPS-694: the localized pages (/hy, /ru, /es) read the Chambers brand kit.
const css = readFileSync("src/components/intl/intl.css", "utf8").replaceAll(
  "\r\n",
  "\n",
);
const tokens = readFileSync("src/components/v3/tokens.css", "utf8");
const leadForm = readFileSync("src/components/intl/intl-lead-form.tsx", "utf8");

const HEX =
  /(?<![&\w#])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/;

/** The declaration block of the rule whose selector list starts with `selector`. */
function ruleBody(selector: string): string {
  const start = css.indexOf(`${selector}`);
  expect(start, `rule for ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

describe("localized pages on the Chambers kit (OPS-694)", () => {
  it("holds no hex colour in intl.css", () => {
    expect(css).not.toMatch(HEX);
  });

  it("reads only tokens that tokens.css defines", () => {
    const names = [...css.matchAll(/var\((--mmg-[\w-]+)\)/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of new Set(names)) {
      expect(tokens, name).toContain(`${name}:`);
    }
  });

  it("sets Armenian headings at weight 600, line height 1.3 on the Armenian token", () => {
    const body = ruleBody(".lang-hy .intl-page .intl-h1,");
    expect(body).toContain("font-family: var(--mmg-font-heading-armenian)");
    expect(body).toContain("font-weight: 600");
    expect(body).toContain("line-height: 1.3");
    expect(css).toMatch(/\.lang-hy \.intl-page \.intl-card h3 \{/);
  });

  it("does not uppercase or track Armenian eyebrows", () => {
    const body = ruleBody(".lang-hy .intl-eyebrow,");
    expect(body).toContain("text-transform: none");
    expect(body).toContain("letter-spacing: normal");
  });

  it("puts Russian headings on the Georgia token", () => {
    const body = ruleBody(".lang-ru .intl-page .intl-h1,");
    expect(body).toContain("font-family: var(--mmg-font-heading-russian)");
  });

  it("holds no hex colour and no dead field styles in the lead form", () => {
    expect(leadForm).not.toMatch(HEX);
    expect(leadForm).not.toContain("inputStyle");
    expect(leadForm).not.toContain("textareaStyle");
    expect(leadForm).toContain('background: "var(--mmg-bronze)"');
  });

  it("uses the gold token only on the dark ground", () => {
    const rules = css.split("}");
    const gold = rules.filter((r) => r.includes("var(--mmg-gold)"));
    expect(gold.length).toBeGreaterThan(0);
    for (const rule of gold) {
      const selector = rule.slice(0, rule.indexOf("{"));
      expect(selector, selector).toMatch(
        /\.intl-nav|\.v3f-langs-links|\.intl-section-dark/,
      );
    }
  });
});
