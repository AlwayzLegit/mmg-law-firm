#!/usr/bin/env node
/**
 * Kit colours for the generated v3 pages (OPS-690, slice 2 of OPS-643).
 *
 * Run it after every `node convert.mjs` run (and after post-resources.py).
 * It is a post-process over the committed files, not a regeneration, so the
 * hand edits in glendale.tsx and delivery.tsx stay. A second run changes
 * nothing.
 *
 * What it does, in src/components/v3/pages/*.tsx except home.tsx (home is
 * slice 3, OPS-691) and the test files:
 *   - inline style color, accentColor and textDecorationColor set to a retired
 *     gold text shade (#9a7330, #a8813f, #c9a35a) become var(--mmg-bronze),
 *     or var(--mmg-gold) when the nearest ancestor that sets a background sets
 *     a dark one (the kit's text accent on ink);
 *   - inline style background #86662f (the old gold button) becomes
 *     var(--mmg-bronze);
 *   - in v3-generated.css, #755829 (the old hover) becomes
 *     var(--mmg-bronze-hover).
 * Backgrounds and borders in #a8813f and #c9a35a (thin rules, card edges) are
 * decoration, not text, and stay.
 *
 * A text use whose nearest background has no readable colour (an image alone,
 * or a mix of light and dark colours) is left unchanged and listed. A band of
 * a photo under a light rgba() veil reads as light. A page with no ancestor background at all sits on the
 * page's own light ground and is replaced with bronze.
 *
 * Usage: node tools/v3-design/kit-colors.mjs [--check] [--list]
 *   --check  write nothing, exit 1 when a file would change
 *   --list   print every text use that took gold, and every unreadable one
 *
 * It reads TypeScript's parser from the repo's node_modules (already a dev
 * dependency of the app); it adds no dependency of its own.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..", "..");
const require = createRequire(join(ROOT, "package.json"));
const ts = require("typescript");

const PAGES_DIR = join(ROOT, "src/components/v3/pages");
const CSS_FILE = join(ROOT, "src/components/v3/v3-generated.css");
const SKIP = new Set(["home.tsx"]);

const TEXT_PROPS = new Set(["color", "accentColor", "textDecorationColor"]);
const RETIRED_TEXT = new Set(["#9a7330", "#a8813f", "#c9a35a"]);
const OLD_BUTTON = "#86662f";
const OLD_HOVER = "#755829";
const DARK_LIST = new Set(["#12171b", "#131a20", "#14263a", "#1c2b3d"]);

const args = new Set(process.argv.slice(2));
const CHECK = args.has("--check");
const LIST = args.has("--list");

function luminance(hex) {
  const h = hex.length === 4 ? "#" + [...hex.slice(1)].map((c) => c + c).join("") : hex;
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(h.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function isDark(hex) {
  const h = hex.toLowerCase();
  return DARK_LIST.has(h) || luminance(h) < 0.2;
}

const propName = (p) =>
  ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;

/** The `style` object literal of a JSX element's opening tag, or null. */
function styleObject(openingLike) {
  for (const a of openingLike.attributes.properties) {
    if (
      ts.isJsxAttribute(a) &&
      a.name.getText() === "style" &&
      a.initializer &&
      ts.isJsxExpression(a.initializer) &&
      a.initializer.expression &&
      ts.isObjectLiteralExpression(a.initializer.expression)
    ) {
      return a.initializer.expression;
    }
  }
  return null;
}

/**
 * "dark", "light" or "unreadable" for the nearest element (the one that holds
 * the node, then its ancestors) that sets a background in its inline style. "light" when
 * no ancestor sets one.
 */
function groundOf(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (!ts.isJsxElement(p) && !ts.isJsxSelfClosingElement(p)) continue;
    const opening = ts.isJsxElement(p) ? p.openingElement : p;
    const obj = styleObject(opening);
    if (!obj) continue;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = propName(prop);
      if (name !== "background" && name !== "backgroundColor") continue;
      if (!ts.isStringLiteralLike(prop.initializer)) return "unreadable";
      const v = prop.initializer.text;
      const hexes = [
        ...(v.match(/#[0-9a-fA-F]{3,6}\b/g) ?? []),
        ...[...v.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)].map(
          (m) => "#" + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join(""),
        ),
      ];
      if (!hexes.length) {
        // transparent / none / inherit do not set a ground; anything else
        // (url(), a named colour, rgba) cannot be read here
        if (/^(transparent|none|inherit|initial|unset)$/i.test(v.trim())) continue;
        return "unreadable";
      }
      return hexes.every(isDark) ? "dark" : hexes.some(isDark) ? "unreadable" : "light";
    }
  }
  return "light";
}

function processPage(file) {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const edits = [];
  const report = { bronze: 0, gold: 0, buttons: 0, unreadable: [], goldUses: [] };

  const visit = (node) => {
    if (ts.isJsxAttribute(node) && /^(style|[a-z]+Style)$/.test(node.name.getText())) {
      const obj =
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        ts.isObjectLiteralExpression(node.initializer.expression)
          ? node.initializer.expression
          : null;
      if (obj) {
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteralLike(prop.initializer)) continue;
          const name = propName(prop);
          const value = prop.initializer.text.toLowerCase();
          const at = sf.getLineAndCharacterOfPosition(prop.getStart(sf));
          const where = `${relative(ROOT, file)}:${at.line + 1}`;
          const lit = prop.initializer;
          if (TEXT_PROPS.has(name) && RETIRED_TEXT.has(value)) {
            const ground = groundOf(node);
            if (ground === "unreadable") {
              report.unreadable.push(`${where} ${name} ${value}`);
              continue;
            }
            const to = ground === "dark" ? "var(--mmg-gold)" : "var(--mmg-bronze)";
            edits.push([lit.getStart(sf), lit.getEnd(), `"${to}"`]);
            if (ground === "dark") {
              report.gold++;
              report.goldUses.push(`${where} ${name} ${value}`);
            } else {
              report.bronze++;
            }
          } else if (name === "background" && value === OLD_BUTTON) {
            edits.push([lit.getStart(sf), lit.getEnd(), `"var(--mmg-bronze)"`]);
            report.buttons++;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  let out = src;
  for (const [s, e, text] of edits.sort((a, b) => b[0] - a[0])) {
    out = out.slice(0, s) + text + out.slice(e);
  }
  return { src, out, report };
}

let total = { bronze: 0, gold: 0, buttons: 0, unreadable: 0, css: 0 };
const changed = [];
const lines = [];
const goldUses = [];
const unreadable = [];

const files = readdirSync(PAGES_DIR)
  .filter((f) => f.endsWith(".tsx") && !SKIP.has(f))
  .sort();

for (const f of files) {
  const file = join(PAGES_DIR, f);
  const { src, out, report } = processPage(file);
  const n = report.bronze + report.gold + report.buttons;
  if (n) lines.push(`${f}: ${n} (text bronze ${report.bronze}, text gold ${report.gold}, button ${report.buttons})`);
  total.bronze += report.bronze;
  total.gold += report.gold;
  total.buttons += report.buttons;
  total.unreadable += report.unreadable.length;
  goldUses.push(...report.goldUses);
  unreadable.push(...report.unreadable);
  if (out !== src) {
    changed.push(relative(ROOT, file));
    if (!CHECK) writeFileSync(file, out);
  }
}

const css = readFileSync(CSS_FILE, "utf8");
const cssOut = css.split(OLD_HOVER).join("var(--mmg-bronze-hover)");
total.css = (css.match(new RegExp(OLD_HOVER, "gi")) ?? []).length;
if (cssOut !== css) {
  changed.push(relative(ROOT, CSS_FILE));
  if (!CHECK) writeFileSync(CSS_FILE, cssOut);
}

console.log(lines.join("\n"));
console.log(
  `\nreplaced in pages: ${total.bronze + total.gold + total.buttons} ` +
    `(text bronze ${total.bronze}, text gold ${total.gold}, buttons ${total.buttons}); ` +
    `v3-generated.css: ${total.css}; unreadable, left unchanged: ${total.unreadable}`,
);
if (LIST) {
  console.log(`\ntext uses that took gold (${goldUses.length}):\n${goldUses.join("\n")}`);
  console.log(`\nunreadable, left unchanged (${unreadable.length}):\n${unreadable.join("\n")}`);
}
if (CHECK && changed.length) {
  console.error(`\n${changed.length} file(s) would change: ${changed.join(", ")}`);
  process.exit(1);
}
