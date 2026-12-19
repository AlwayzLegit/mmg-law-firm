import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// OPS-693: the older look pages (shadcn parts) read the brand kit through
// the one .theme-v3 token rule in v3.css.
const css = readFileSync("src/components/v3/v3.css", "utf8").replaceAll(
  "\r\n",
  "\n",
);
const tokens = readFileSync("src/components/v3/tokens.css", "utf8").replaceAll(
  "\r\n",
  "\n",
);
const ctaBand = readFileSync("src/components/marketing/cta-band.tsx", "utf8");
const eyebrow = readFileSync(
  "src/components/marketing/section-eyebrow.tsx",
  "utf8",
);

function tokenRule(): string {
  const start = css.indexOf(".theme-v3 {\n  --font-inter");
  expect(start).toBeGreaterThan(-1);
  const end = css.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(start);
  return css.slice(start, end);
}

const KIT_VALUES: ReadonlyArray<readonly [string, string]> = [
  ["--destructive", "--mmg-error"],
  ["--background", "--mmg-ivory"],
  ["--foreground", "--mmg-ink"],
  ["--card", "--mmg-card"],
  ["--card-foreground", "--mmg-ink"],
  ["--popover", "--mmg-card"],
  ["--popover-foreground", "--mmg-ink"],
  ["--primary", "--mmg-bronze"],
  ["--primary-foreground", "--mmg-card"],
  ["--secondary", "--mmg-sand"],
  ["--secondary-foreground", "--mmg-ink"],
  ["--muted", "--mmg-sand"],
  ["--muted-foreground", "--mmg-muted"],
  ["--accent", "--mmg-sand"],
  ["--accent-foreground", "--mmg-ink"],
  ["--border", "--mmg-line"],
  ["--input", "--mmg-field-border"],
  ["--ring", "--mmg-bronze"],
  ["--color-brand-500", "--mmg-bronze"],
  ["--color-brand-600", "--mmg-bronze-hover"],
  ["--color-brand-700", "--mmg-ink"],
  ["--color-brand-800", "--mmg-ink"],
  ["--color-brand-900", "--mmg-ink"],
  ["--color-gold-300", "--mmg-gold"],
  ["--color-gold-500", "--mmg-bronze"],
  ["--color-gold-600", "--mmg-bronze"],
  ["--color-gold-700", "--mmg-bronze"],
];

describe("older look pages on the Chambers kit (OPS-693)", () => {
  it("lists 27 token pairs", () => {
    expect(KIT_VALUES).toHaveLength(27);
  });

  it.each(KIT_VALUES)("sets %s to var(%s)", (name, kit) => {
    const rule = tokenRule();
    const line = rule.split("\n").find((l) => l.startsWith(`  ${name}: `));
    expect(line).toBe(`  ${name}: var(${kit});`);
  });

  it("only points at kit tokens that tokens.css defines", () => {
    const names = new Set(
      [...tokenRule().matchAll(/var\((--mmg-[a-z0-9-]+)\)/g)].map((m) => m[1]),
    );
    expect(names.size).toBeGreaterThan(0);
    for (const name of names) {
      expect(tokens).toContain(`${name}:`);
    }
  });

  it("leaves exactly 6 hex values in the rule", () => {
    const hex = tokenRule().match(/#[0-9a-fA-F]{6}\b/g) ?? [];
    expect(hex).toHaveLength(6);
  });

  it("puts the CTA band on flat ink with gold on ink", () => {
    expect(ctaBand).not.toContain("linear-gradient(120deg");
    expect(ctaBand).toContain("bg-[var(--mmg-ink)]");
    expect(ctaBand).toContain("bg-[var(--mmg-gold)]");
  });

  it("keeps the inverted eyebrow gold", () => {
    expect(eyebrow).toContain("var(--mmg-gold)");
  });
});
