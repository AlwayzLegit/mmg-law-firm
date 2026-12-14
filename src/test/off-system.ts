/**
 * Off-system style counting for the design checks (OPS-642, spec on OPS-639).
 * Pure functions plus one file walker; nothing here is imported by the app.
 * It lives in src/test/ because the deploy skip list (cloudflare-deploy.yml)
 * skips that folder, so adding it deploys nothing.
 *
 * What counts, in one file:
 * - hex: every #rgb, #rrggbb or #rrggbbaa colour literal. Token values count
 *   too: a page on the kit uses var(--mmg-...) and never a hex (brand kit,
 *   "Don't"). HTML character references such as &#169; are not colours.
 * - fontSize: a font size in CSS (font-size: 15px), in a JSX style object
 *   (fontSize: 15 or "0.9rem") or in a Tailwind arbitrary value (text-[15px])
 *   whose size in px is not in the token set (fontSizes in src/lib/design/tokens.ts).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fontSizes } from "@/lib/design/tokens";

export interface OffSystemCount {
  hex: number;
  fontSize: number;
}

/** The folders the check reads: public page code. The admin is out of scope. */
export const SCOPE_DIRS = [
  "src/components/v3",
  "src/components/intl",
  "src/app/(marketing)",
] as const;

/** Files that define the tokens themselves, so they are not counted. */
export const SCOPE_EXCLUDE = ["src/components/v3/tokens.css"] as const;

const HEX =
  /(?<![&\w#])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-zA-Z_-])/g;
const CSS_FONT_SIZE = /font-size\s*:\s*([0-9]*\.?[0-9]+)\s*(px|rem)\b/gi;
const JSX_FONT_SIZE =
  /\bfontSize\s*:\s*(?:(["'`])\s*([0-9]*\.?[0-9]+)\s*(px|rem)\s*\1|([0-9]*\.?[0-9]+)(?![0-9.]*\s*(?:px|rem|em|%)))/g;
const TW_FONT_SIZE = /\btext-\[([0-9]*\.?[0-9]+)(px|rem)\]/g;

const tokenSizes = new Set<number>(fontSizes);

function toPx(value: string, unit: string | undefined): number {
  const n = Number(value);
  return unit === "rem" ? Math.round(n * 16 * 100) / 100 : n;
}

/** Count the off-system styles in one file's source. */
export function countOffSystem(source: string): OffSystemCount {
  const hex = (source.match(HEX) ?? []).length;
  let fontSize = 0;
  for (const m of source.matchAll(CSS_FONT_SIZE)) {
    if (!tokenSizes.has(toPx(m[1], m[2].toLowerCase()))) fontSize += 1;
  }
  for (const m of source.matchAll(JSX_FONT_SIZE)) {
    const px = m[2] !== undefined ? toPx(m[2], m[3]) : toPx(m[4], "px");
    if (!tokenSizes.has(px)) fontSize += 1;
  }
  for (const m of source.matchAll(TW_FONT_SIZE)) {
    if (!tokenSizes.has(toPx(m[1], m[2]))) fontSize += 1;
  }
  return { hex, fontSize };
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
}

/** The files in scope, as posix paths relative to the repo root, sorted. */
export function filesInScope(root: string): string[] {
  const all: string[] = [];
  for (const d of SCOPE_DIRS) {
    try {
      walk(join(root, d), all);
    } catch {
      // A folder that does not exist has no files.
    }
  }
  return all
    .map((f) => relative(root, f).split(sep).join("/"))
    .filter((f) => /\.(ts|tsx|css)$/.test(f))
    .filter((f) => !/\.test\.tsx?$/.test(f))
    .filter((f) => !(SCOPE_EXCLUDE as readonly string[]).includes(f))
    .sort();
}

/** Counts for every file in scope that has any. */
export function countScope(root: string): Record<string, OffSystemCount> {
  const out: Record<string, OffSystemCount> = {};
  for (const f of filesInScope(root)) {
    const c = countOffSystem(readFileSync(join(root, f), "utf8"));
    if (c.hex > 0 || c.fontSize > 0) out[f] = c;
  }
  return out;
}
