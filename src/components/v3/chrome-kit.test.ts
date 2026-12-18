import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// OPS-692: the header and footer rules of v3-chrome.css read the brand kit's tokens.
const chrome = readFileSync(
  "src/components/v3/v3-chrome.css",
  "utf8",
).replaceAll("\r\n", "\n");
const footer = readFileSync("src/components/v3/v3-footer.tsx", "utf8");

const DOCK_COMMENT =
  "/* --------------------------------------------------- mobile call dock ---- */";

describe("header and footer on the Chambers kit (OPS-692)", () => {
  const headerAndFooter = chrome.slice(0, chrome.indexOf(DOCK_COMMENT));

  it("finds the call dock comment that ends the header and footer rules", () => {
    expect(chrome.indexOf(DOCK_COMMENT)).toBeGreaterThan(0);
  });

  it("holds no hex colour in the header and footer rules", () => {
    expect(headerAndFooter).not.toMatch(
      /(?<![&\w#])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/,
    );
  });

  it("puts the header and the footer on the one ink", () => {
    expect(chrome).toContain(".v3f {\n  background: var(--mmg-ink);");
    expect(chrome).toMatch(/\.v3h \{[^}]*background: var\(--mmg-ink\);/);
  });

  it("spaces the footer language links on English pages", () => {
    expect(chrome).toContain(".v3f-langs-row {");
    expect(footer).toContain("v3f-langs-links v3f-langs-row");
  });
});
