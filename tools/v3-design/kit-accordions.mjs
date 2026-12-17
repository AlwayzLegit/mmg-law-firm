#!/usr/bin/env node
/**
 * Kit accordions for the generated v3 pages (OPS-705, slice 2b of OPS-643).
 *
 * Run it after kit-colors.mjs, which runs after every `node convert.mjs` run
 * (and after post-resources.py). It is a post-process over the committed
 * files, not a regeneration, so the hand edits in glendale.tsx and
 * delivery.tsx stay. A second run changes nothing.
 *
 * What it does, in src/components/v3/pages/*.tsx except home.tsx (slice 3,
 * OPS-691) and the test files:
 *   - every FAQ toggle (a <button> whose data-v3-aria key matches /faq/i, or
 *     starts with fqE as on faqs.tsx) gets the class ds-accordion-toggle (and
 *     ds-accordion-toggle--on-dark on a dark band), keeping its vh- class;
 *   - it drops the inline style keys the class now sets: width, display,
 *     justifyContent, gridTemplateColumns, alignItems, gap, fontSize,
 *     fontFamily, fontWeight, lineHeight, color and textAlign. Padding is
 *     dropped too, except a non-zero horizontal part, kept as paddingInline.
 *     border, borderBottom and background stay;
 *   - it removes the toggle's own plus/minus icon: a plus.svg/minus.svg image
 *     pair, a v3-keep span holding "+" or the minus sign, or a trailing
 *     aria-hidden svg. The class draws the sign from aria-expanded, so it
 *     also follows the state on the pages whose old icon never flipped. The
 *     question text stays word for word;
 *   - where the icon stood before the question, the answer's left padding
 *     (the icon column) goes to 0 so the answer lines up with the question;
 *   - in consult.tsx (the Contact page body) every h1, h2 and h3 gets
 *     ds-heading and ds-heading--1, --2 or --3 (and --on-dark on a dark
 *     band), and loses the inline fontSize, lineHeight, fontWeight,
 *     letterSpacing and color. Margins, ids and text stay.
 *
 * A dark band is the nearest ancestor (or the element itself) that sets an
 * inline background with a dark colour, as kit-colors.mjs reads it. A toggle
 * or heading whose ground cannot be read is left unchanged and listed.
 *
 * Usage: node tools/v3-design/kit-accordions.mjs [--check] [--list]
 *   --check  write nothing, exit 1 when a file would change
 *   --list   print every toggle on a dark band, every padding change, every
 *            unreadable one and every colour that disagrees with its band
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
const SKIP = new Set(["home.tsx"]);
const HEADING_FILE = "consult.tsx";

const TOGGLE_CLASS = "ds-accordion-toggle";
const TOGGLE_DARK = "ds-accordion-toggle--on-dark";
const DROP_TOGGLE = new Set([
  "width",
  "display",
  "justifyContent",
  "gridTemplateColumns",
  "alignItems",
  "gap",
  "fontSize",
  "fontFamily",
  "fontWeight",
  "lineHeight",
  "color",
  "textAlign",
]);
const DROP_HEADING = new Set([
  "fontSize",
  "lineHeight",
  "fontWeight",
  "letterSpacing",
  "color",
]);
const DARK_LIST = new Set([
  "#12171b",
  "#131a20",
  "#14263a",
  "#1c2b3d",
  "#1f292e",
]);

const args = new Set(process.argv.slice(2));
const CHECK = args.has("--check");
const LIST = args.has("--list");

function luminance(hex) {
  const h =
    hex.length === 4 ? "#" + [...hex.slice(1)].map((c) => c + c).join("") : hex;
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

const isElement = (n) => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n);
const openingOf = (n) => (ts.isJsxElement(n) ? n.openingElement : n);

function attrOf(opening, name) {
  for (const a of opening.attributes.properties) {
    if (ts.isJsxAttribute(a) && a.name.getText() === name) return a;
  }
  return null;
}

/** The string value of a string-literal attribute (name="x" or name={"x"}). */
function stringAttr(opening, name) {
  const a = attrOf(opening, name);
  if (!a || !a.initializer) return null;
  if (ts.isStringLiteral(a.initializer)) return a.initializer.text;
  if (
    ts.isJsxExpression(a.initializer) &&
    a.initializer.expression &&
    ts.isStringLiteralLike(a.initializer.expression)
  ) {
    return a.initializer.expression.text;
  }
  return null;
}

/** The inline style object literal of an element, with its attribute, or null. */
function styleOf(opening) {
  const a = attrOf(opening, "style");
  if (
    a &&
    a.initializer &&
    ts.isJsxExpression(a.initializer) &&
    a.initializer.expression &&
    ts.isObjectLiteralExpression(a.initializer.expression)
  ) {
    return { attr: a, obj: a.initializer.expression };
  }
  return null;
}

function styleValue(opening, key) {
  const s = styleOf(opening);
  if (!s) return null;
  for (const p of s.obj.properties) {
    if (
      ts.isPropertyAssignment(p) &&
      propName(p) === key &&
      ts.isStringLiteralLike(p.initializer)
    ) {
      return p.initializer.text;
    }
  }
  return null;
}

/** "dark" or "light" for the background an element sits on, or "unreadable".
 *  Starts at the element itself, then its ancestors; "light" when none sets one. */
function groundOf(node) {
  for (let p = node; p; p = p.parent) {
    if (!isElement(p)) continue;
    const s = styleOf(openingOf(p));
    if (!s) continue;
    for (const prop of s.obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = propName(prop);
      if (name !== "background" && name !== "backgroundColor") continue;
      if (!ts.isStringLiteralLike(prop.initializer)) return "unreadable";
      const v = prop.initializer.text;
      const hexes = [
        ...(v.match(/#[0-9a-fA-F]{3,6}\b/g) ?? []),
        ...[...v.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)].map(
          (m) =>
            "#" +
            [m[1], m[2], m[3]]
              .map((n) => Number(n).toString(16).padStart(2, "0"))
              .join(""),
        ),
      ];
      if (!hexes.length) {
        if (/^(transparent|none|inherit|initial|unset)$/i.test(v.trim()))
          continue;
        return "unreadable";
      }
      return hexes.every(isDark)
        ? "dark"
        : hexes.some(isDark)
          ? "unreadable"
          : "light";
    }
  }
  return "light";
}

/** The visible text of a JSX subtree: text nodes and string expressions. */
function textOf(node) {
  let out = "";
  const walk = (n) => {
    if (ts.isJsxText(n)) out += n.text;
    else if (
      ts.isJsxExpression(n) &&
      ts.isJsxElement(n.parent) &&
      n.expression &&
      ts.isStringLiteralLike(n.expression)
    ) {
      out += n.expression.text;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return out;
}

function descendants(node, test) {
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (test(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

const PM_SRC = /(?:^|\/)(?:plus|minus)(?:-gold)?\.svg$/;

/** "image", "text", "svg" or null: what kind of plus/minus icon a child is. */
function iconKind(child) {
  if (!isElement(child)) return null;
  const rest = textOf(child)
    .replace(/[+−–—-]/g, "")
    .trim();
  if (rest) return null;
  const hasImage = descendants(child, (n) => {
    if (!isElement(n)) return false;
    const op = openingOf(n);
    return (
      op.tagName.getText() === "V3Img" &&
      PM_SRC.test(stringAttr(op, "src") ?? "")
    );
  });
  if (hasImage) return "image";
  const op = openingOf(child);
  if ((stringAttr(op, "className") ?? "").split(/\s+/).includes("v3-keep"))
    return "text";
  const hasSvg = descendants(
    child,
    (n) => isElement(n) && openingOf(n).tagName.getText() === "svg",
  );
  if (hasSvg) return "svg";
  return null;
}

/** [left, right] of a padding shorthand, or null when it cannot be read. */
function horizontal(padding) {
  const parts = padding.trim().split(/\s+(?![^(]*\))/);
  if (parts.length === 1) return [parts[0], parts[0]];
  if (parts.length === 2 || parts.length === 3) return [parts[1], parts[1]];
  if (parts.length === 4) return [parts[3], parts[1]];
  return null;
}
const isZero = (v) => /^0(px|rem|em)?$/.test(v);

/** Text for a style object holding only the kept properties, or "" when none. */
function rebuildStyle(sf, s, drop, extra) {
  const kept = [];
  for (const p of s.obj.properties) {
    const name = ts.isPropertyAssignment(p) ? propName(p) : null;
    if (name && drop(name, p)) continue;
    kept.push(p.getText(sf));
  }
  kept.push(...extra);
  return kept.length ? `{${kept.join(",")}}` : "";
}

function addClass(sf, opening, add, edits) {
  const a = attrOf(opening, "className");
  const current = stringAttr(opening, "className");
  if (current === null) {
    if (a) return false; // an expression: leave it, and the caller lists it
    edits.push([
      opening.tagName.getEnd(),
      opening.tagName.getEnd(),
      ` className="${add.join(" ")}"`,
    ]);
    return true;
  }
  const have = current.split(/\s+/);
  const missing = add.filter((c) => !have.includes(c));
  if (!missing.length) return true;
  const lit = ts.isStringLiteral(a.initializer)
    ? a.initializer
    : a.initializer.expression;
  edits.push([
    lit.getStart(sf),
    lit.getEnd(),
    `"${[...missing, current].join(" ")}"`,
  ]);
  return true;
}

function isToggleKey(v) {
  return /faq/i.test(v) || v.startsWith("fqE");
}

function processFile(file, name) {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const where = (n) =>
    `${name}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  const edits = [];
  const rep = {
    toggles: 0,
    image: 0,
    text: 0,
    svg: 0,
    dark: [],
    padding: [],
    unreadable: [],
    noIcon: [],
    badClass: [],
    unknownKeys: new Set(),
    mismatch: [],
    headings: 0,
    headingDark: [],
    headingColors: [],
  };

  const doToggle = (node) => {
    const opening = node.openingElement;
    rep.toggles++;
    const ground = groundOf(node);
    if (ground === "unreadable") {
      rep.unreadable.push(where(node));
      return;
    }
    const dark = ground === "dark";
    if (dark)
      rep.dark.push(`${where(node)} ${stringAttr(opening, "data-v3-aria")}`);

    // a colour that disagrees with its band is listed for a look
    const old = styleValue(opening, "color");
    if (old && /^#[0-9a-f]{3,6}$/i.test(old) && isDark(old) === dark) {
      rep.mismatch.push(`${where(node)} text ${old} on a ${ground} band`);
    }

    if (
      !addClass(
        sf,
        opening,
        dark ? [TOGGLE_CLASS, TOGGLE_DARK] : [TOGGLE_CLASS],
        edits,
      )
    ) {
      rep.badClass.push(where(node));
      return;
    }

    // the style: drop what the class sets, keep paddingInline
    const s = styleOf(opening);
    if (s) {
      const extra = [];
      const pad = styleValue(opening, "padding");
      if (pad !== null) {
        const h = horizontal(pad);
        if (h && (!isZero(h[0]) || !isZero(h[1]))) {
          if (h[0] === h[1]) extra.push(`paddingInline:"${h[0]}"`);
          else {
            if (!isZero(h[0])) extra.push(`paddingLeft:"${h[0]}"`);
            if (!isZero(h[1])) extra.push(`paddingRight:"${h[1]}"`);
          }
        }
      }
      const KEEP = new Set([
        "border",
        "borderBottom",
        "background",
        "paddingInline",
        "paddingLeft",
        "paddingRight",
      ]);
      const text = rebuildStyle(
        sf,
        s,
        (k) => {
          if (k === "padding") return true;
          if (DROP_TOGGLE.has(k)) return true;
          if (!KEEP.has(k)) rep.unknownKeys.add(k);
          return false;
        },
        extra,
      );
      const before = s.obj.getText(sf);
      if (text === "") {
        const a = s.attr;
        edits.push([a.getFullStart(), a.getEnd(), ""]);
      } else if (text !== before) {
        edits.push([s.obj.getStart(sf), s.obj.getEnd(), text]);
      }
    }

    // the icon
    const kids = node.children.filter(
      (c) => !(ts.isJsxText(c) && !c.text.trim()),
    );
    let iconIndex = -1;
    let textIndex = -1;
    let icons = 0;
    kids.forEach((c, i) => {
      const k = iconKind(c);
      if (k) {
        if (++icons > 1)
          rep.noIcon.push(`${where(node)} (more than one icon: ${icons})`);
        rep[k]++;
        edits.push([c.getStart(sf), c.getEnd(), ""]);
        iconIndex = i;
      } else if (textIndex < 0) {
        textIndex = i;
      }
    });
    // an icon already removed by an earlier run leaves nothing to count
    if (
      iconIndex < 0 &&
      !stringAttr(opening, "className")?.split(/\s+/).includes(TOGGLE_CLASS)
    ) {
      rep.noIcon.push(where(node));
    }

    // an icon column before the question: the answer loses its left indent
    if (iconIndex >= 0 && iconIndex < textIndex) {
      // the button may sit alone in a heading; the answer follows the heading
      const live = (p) =>
        p.children.filter((c) => !(ts.isJsxText(c) && !c.text.trim()));
      let anchor = node;
      while (ts.isJsxElement(anchor.parent) && live(anchor.parent).length === 1)
        anchor = anchor.parent;
      const sibs = live(anchor.parent);
      const next = sibs[sibs.indexOf(anchor) + 1];
      if (next && isElement(next)) {
        const hit = [];
        const walk = (n) => {
          if (hit.length) return;
          if (isElement(n)) {
            const sp = styleOf(openingOf(n));
            const padding = styleValue(openingOf(n), "padding");
            if (sp && padding) {
              hit.push({ sp, padding });
              return;
            }
          }
          ts.forEachChild(n, walk);
        };
        walk(next);
        if (hit.length) {
          const parts = hit[0].padding.trim().split(/\s+/);
          if (parts.length === 4 && !isZero(parts[3])) {
            const lit = hit[0].sp.obj.properties.find(
              (p) => ts.isPropertyAssignment(p) && propName(p) === "padding",
            ).initializer;
            parts[3] = "0";
            edits.push([
              lit.getStart(sf),
              lit.getEnd(),
              `"${parts.join(" ")}"`,
            ]);
            rep.padding.push(
              `${where(node)} answer padding ${hit[0].padding} -> ${parts.join(" ")}`,
            );
          }
        }
      }
    }
  };

  const doHeading = (node) => {
    const opening = node.openingElement;
    const level = Number(opening.tagName.getText().slice(1));
    rep.headings++;
    const ground = groundOf(node);
    if (ground === "unreadable") {
      rep.unreadable.push(where(node));
      return;
    }
    const dark = ground === "dark";
    if (dark) rep.headingDark.push(where(node));
    const color = styleValue(opening, "color");
    rep.headingColors.push(
      `${where(node)} h${level} ${color ?? "(none)"} on ${ground}`,
    );
    const add = [
      "ds-heading",
      `ds-heading--${level}`,
      ...(dark ? ["ds-heading--on-dark"] : []),
    ];
    if (!addClass(sf, opening, add, edits)) {
      rep.badClass.push(where(node));
      return;
    }
    const s = styleOf(opening);
    if (s) {
      const text = rebuildStyle(sf, s, (k) => DROP_HEADING.has(k), []);
      const before = s.obj.getText(sf);
      if (text === "") edits.push([s.attr.getFullStart(), s.attr.getEnd(), ""]);
      else if (text !== before)
        edits.push([s.obj.getStart(sf), s.obj.getEnd(), text]);
    }
  };

  const visit = (node) => {
    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText();
      if (tag === "button") {
        const key = stringAttr(node.openingElement, "data-v3-aria");
        if (key !== null && isToggleKey(key)) doToggle(node);
      } else if (name === HEADING_FILE && /^h[123]$/.test(tag)) {
        doHeading(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // class edits share a position with nothing else; apply from the end
  let out = src;
  for (const [s, e, text] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) {
    out = out.slice(0, s) + text + out.slice(e);
  }
  return { src, out, rep };
}

const files = readdirSync(PAGES_DIR)
  .filter((f) => f.endsWith(".tsx") && !SKIP.has(f))
  .sort();

const tot = {
  toggles: 0,
  image: 0,
  text: 0,
  svg: 0,
  headings: 0,
  dark: [],
  headingDark: [],
  padding: [],
  unreadable: [],
  noIcon: [],
  badClass: [],
  mismatch: [],
  headingColors: [],
  unknownKeys: new Set(),
};
const changed = [];
const lines = [];

for (const f of files) {
  const file = join(PAGES_DIR, f);
  const { src, out, rep } = processFile(file, f);
  if (rep.toggles || rep.headings) {
    lines.push(
      `${f}: toggles ${rep.toggles} (image ${rep.image}, text ${rep.text}, svg ${rep.svg})` +
        (rep.headings ? `, headings ${rep.headings}` : ""),
    );
  }
  for (const k of ["toggles", "image", "text", "svg", "headings"])
    tot[k] += rep[k];
  for (const k of [
    "dark",
    "headingDark",
    "padding",
    "unreadable",
    "noIcon",
    "badClass",
    "mismatch",
    "headingColors",
  ]) {
    tot[k].push(...rep[k]);
  }
  rep.unknownKeys.forEach((k) => tot.unknownKeys.add(k));
  if (out !== src) {
    changed.push(relative(ROOT, file));
    if (!CHECK) writeFileSync(file, out);
  }
}

console.log(lines.join("\n"));
console.log(
  `\nFAQ toggles: ${tot.toggles} (icons removed this run: image ${tot.image}, text ${tot.text}, svg ${tot.svg}); ` +
    `on a dark band: ${tot.dark.length}; answer paddings changed: ${tot.padding.length}; ` +
    `${HEADING_FILE} headings: ${tot.headings} (on a dark band: ${tot.headingDark.length}); ` +
    `unreadable, left unchanged: ${tot.unreadable.length}`,
);
if (tot.noIcon.length)
  console.log(
    `\ntoggles with no icon found (check them): ${tot.noIcon.join(", ")}`,
  );
if (tot.badClass.length)
  console.log(
    `\nclassName is an expression, left unchanged: ${tot.badClass.join(", ")}`,
  );
if (tot.unknownKeys.size)
  console.log(
    `\nstyle keys kept that the script does not know: ${[...tot.unknownKeys].join(", ")}`,
  );
if (LIST) {
  console.log(
    `\ntoggles on a dark band (${tot.dark.length}):\n${tot.dark.join("\n")}`,
  );
  console.log(
    `\nheadings on a dark band (${tot.headingDark.length}):\n${tot.headingDark.join("\n")}`,
  );
  console.log(
    `\nanswer paddings changed (${tot.padding.length}):\n${tot.padding.join("\n")}`,
  );
  console.log(
    `\nunreadable, left unchanged (${tot.unreadable.length}):\n${tot.unreadable.join("\n")}`,
  );
  console.log(
    `\ntoggle colours that disagree with their band (${tot.mismatch.length}):\n${tot.mismatch.join("\n")}`,
  );
  console.log(`\nheading colours:\n${tot.headingColors.join("\n")}`);
}
if (CHECK && changed.length) {
  console.error(
    `\n${changed.length} file(s) would change: ${changed.join(", ")}`,
  );
  process.exit(1);
}
