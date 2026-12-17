import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// OPS-705: every FAQ toggle on the generated v3 pages is a button with the
// kit's accordion look (ds-accordion-toggle), and its plus or minus is drawn
// by the stylesheet from aria-expanded. tools/v3-design/kit-accordions.mjs
// does that after kit-colors.mjs, after every convert.mjs run. If this test
// fails after a regeneration, run `node tools/v3-design/kit-accordions.mjs`
// (see tools/v3-design/README.md).
const PAGES = "src/components/v3/pages";
const DS_CSS = "src/components/v3/ds.css";

// home.tsx is the one exception until slice 3 (OPS-691) moves it onto the kit.
const EXCEPTIONS = new Set(["home.tsx"]);

const pageFiles = readdirSync(PAGES).filter(
  (f) => f.endsWith(".tsx") && !EXCEPTIONS.has(f),
);

type Toggle = { file: string; key: string; attrs: string; inner: string };

const isFaqKey = (key: string) => /faq/i.test(key) || key.startsWith("fqE");

function togglesOf(file: string): Toggle[] {
  const source = readFileSync(join(PAGES, file), "utf8");
  const out: Toggle[] = [];
  for (const m of source.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const key = m[1].match(/data-v3-aria="([^"]*)"/)?.[1];
    if (key && isFaqKey(key)) out.push({ file, key, attrs: m[1], inner: m[2] });
  }
  return out;
}

const toggles = pageFiles.flatMap(togglesOf);
const rerun =
  "OPS-705: run node tools/v3-design/kit-accordions.mjs after kit-colors.mjs";

describe("v3 FAQ toggles use the kit's accordion look (OPS-705)", () => {
  it("finds the generated pages and all 221 FAQ toggles", () => {
    expect(pageFiles.length).toBeGreaterThan(40);
    expect(pageFiles).not.toContain("home.tsx");
    expect(toggles).toHaveLength(221);
  });

  it("leaves the other toggles (results rows) alone", () => {
    const other = pageFiles
      .flatMap((f) => {
        const source = readFileSync(join(PAGES, f), "utf8");
        return [
          ...source.matchAll(/<button\b[^>]*data-v3-aria="([^"]*)"/g),
        ].map((m) => m[1]);
      })
      .filter((k) => !isFaqKey(k));
    expect(other.sort()).toEqual(
      [
        ...[
          "crRows.0.open",
          "crRows.1.open",
          "crRows.2.open",
          "crRows.3.open",
          "crRows.4.open",
        ],
        ...[
          "mkrRows.0.open",
          "mkrRows.1.open",
          "mkrRows.2.open",
          "mkrRows.3.open",
          "mkrRows.4.open",
        ],
        ...["wdRows.0.open", "wdRows.1.open", "wdRows.2.open", "wdRows.3.open"],
      ].sort(),
    );
  });

  it.each(pageFiles.filter((f) => togglesOf(f).length))(
    "%s: every FAQ toggle carries ds-accordion-toggle and holds its question",
    (file) => {
      for (const t of togglesOf(file)) {
        expect(t.attrs, `${t.file} ${t.key}: ${rerun}`).toMatch(
          /className="(?:[^"]* )?ds-accordion-toggle(?: [^"]*)?"/,
        );
        // the question stays: text is left in the button once the icon is gone
        expect(
          t.inner.replace(/<[^>]+>/g, "").trim().length,
          `${t.file} ${t.key}`,
        ).toBeGreaterThan(8);
      }
    },
  );

  it("no FAQ toggle holds a plus or minus image, a v3-keep span or an svg", () => {
    const left = toggles.filter((t) => /V3Img|v3-keep|<svg/.test(t.inner));
    expect(
      left.map((t) => `${t.file} ${t.key}`),
      rerun,
    ).toEqual([]);
  });

  it("no FAQ toggle keeps an inline colour, size, gap or vertical padding", () => {
    const bad = toggles.filter((t) => {
      const style = t.attrs.match(/style=\{\{(.*)\}\}/)?.[1] ?? "";
      if (
        /(?:^|,)(?:color|fontSize|fontWeight|lineHeight|fontFamily|gap|display|width|justifyContent|alignItems|gridTemplateColumns|textAlign|padding)\s*:/.test(
          style,
        )
      ) {
        return true;
      }
      // what is kept: border, borderBottom, background, paddingInline (left, right)
      return style
        .split(/,(?![^(]*\))/)
        .filter(Boolean)
        .some(
          (p) =>
            !/^(?:border|borderBottom|background|paddingInline|paddingLeft|paddingRight)\s*:/.test(
              p,
            ),
        );
    });
    expect(
      bad.map((t) => `${t.file} ${t.key}`),
      rerun,
    ).toEqual([]);
  });

  it("only the five toggles of the dark band on catastrophic.tsx take the on-dark look", () => {
    const dark = toggles.filter((t) =>
      t.attrs.includes("ds-accordion-toggle--on-dark"),
    );
    expect(dark.map((t) => t.file)).toEqual(Array(5).fill("catastrophic.tsx"));
  });

  it("the Contact page body's headings are on the kit's heading", () => {
    const source = readFileSync(join(PAGES, "consult.tsx"), "utf8");
    const tags = [...source.matchAll(/<(h[123])\b([^>]*)>/g)];
    expect(tags).toHaveLength(10);
    for (const [, tag, attrs] of tags) {
      const level = tag.slice(1);
      expect(attrs, rerun).toContain(`ds-heading ds-heading--${level}`);
      expect(attrs, rerun).not.toMatch(
        /(?:fontSize|lineHeight|fontWeight|letterSpacing|color)\s*:/,
      );
    }
  });
});

describe("ds.css draws the accordion toggle's sign from aria-expanded (OPS-705)", () => {
  const css = readFileSync(DS_CSS, "utf8");

  it("holds the toggle, its plus, its minus and the on-dark look", () => {
    expect(css).toMatch(/\.theme-v3 \.ds-accordion-toggle \{/);
    expect(css).toMatch(
      /\.theme-v3 \.ds-accordion-toggle::after \{[^}]*content: "\+"/,
    );
    expect(css).toMatch(
      /\.theme-v3 \.ds-accordion-toggle\[aria-expanded="true"\]::after \{[^}]*content: "\\2212"/,
    );
    expect(css).toMatch(/\.theme-v3 \.ds-accordion-toggle--on-dark \{/);
  });

  it("the sign is hidden from a screen reader: aria-expanded carries the state", () => {
    expect(css).toContain('content: "+" / "";');
    expect(css).toContain('content: "\\2212" / "";');
  });

  it("the toggle is 48px high at least, as the kit's button", () => {
    const block =
      css.match(/\.theme-v3 \.ds-accordion-toggle \{([^}]*)\}/)?.[1] ?? "";
    expect(block).toContain("min-height: var(--mmg-button-height)");
  });

  it("the bronze focus ring (and the gold one on dark) cover the toggle", () => {
    const ring =
      css.match(
        /\/\* Focus:[\s\S]*?\{[^}]*outline: var\(--mmg-focus-ring-width\) solid var\(--mmg-bronze\)/,
      )?.[0] ?? "";
    expect(ring).toContain(".theme-v3 .ds-accordion-toggle:focus-visible");
    const gold =
      css.match(/[^}]*\{\s*outline-color: var\(--mmg-gold\)/)?.[0] ?? "";
    expect(gold).toContain(
      ".theme-v3 .ds-accordion-toggle--on-dark:focus-visible",
    );
  });
});
