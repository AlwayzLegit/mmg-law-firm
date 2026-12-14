/**
 * Ratchet for off-system styles (OPS-642, spec on OPS-639).
 *
 * Public page code (src/components/v3, src/components/intl, src/app/(marketing))
 * may not add a raw hex colour or a font size outside the token set. Today's
 * counts per file are the baseline in tools/design-check/off-system-baseline.json.
 * The baseline only goes down: a rollout slice that moves a page onto the kit
 * lowers that page's numbers in the same pull request.
 *
 * To lower the baseline after a slice (and only then):
 *   UPDATE_BASELINE=1 pnpm vitest run src/lib/design/off-system.test.ts
 * That rewrites the JSON from the files as they are and checks nothing else.
 * Review the diff: every number must be lower or gone.
 *
 * How the counting works is in src/test/off-system.ts. Limit: a size inside
 * clamp() or var() is not read; only font-size / fontSize / text-[..] with a
 * plain px or rem value are.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  countOffSystem,
  countScope,
  SCOPE_DIRS,
  type OffSystemCount,
} from "@/test/off-system";

const ROOT = process.cwd();
const BASELINE_PATH = join(ROOT, "tools/design-check/off-system-baseline.json");

interface Baseline {
  files: Record<string, OffSystemCount>;
}

function readBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
}

const current = countScope(ROOT);

if (process.env.UPDATE_BASELINE === "1") {
  const sorted = Object.fromEntries(
    Object.entries(current).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify({ files: sorted }, null, 2)}\n`,
  );
}

describe("off-system styles do not rise (baseline in tools/design-check)", () => {
  const baseline = readBaseline();
  const paths = [
    ...new Set([...Object.keys(baseline.files), ...Object.keys(current)]),
  ].sort();

  it("names the folders it reads", () => {
    expect(SCOPE_DIRS).toEqual([
      "src/components/v3",
      "src/components/intl",
      "src/app/(marketing)",
    ]);
  });

  it("no file has more hex colours or off-token font sizes than its baseline", () => {
    const rises: string[] = [];
    for (const p of paths) {
      const now = current[p] ?? { hex: 0, fontSize: 0 };
      const was = baseline.files[p] ?? { hex: 0, fontSize: 0 }; // a file missing from the baseline must have 0 and 0
      if (now.hex > was.hex || now.fontSize > was.fontSize) {
        rises.push(
          `${p}: hex ${now.hex} (baseline ${was.hex}), font-size ${now.fontSize} (baseline ${was.fontSize})`,
        );
      }
    }
    expect(
      rises,
      "Use the --mmg-* custom properties and the token font sizes (src/lib/design/tokens.ts)",
    ).toEqual([]);
  });

  it("no file is below its baseline: lower the baseline in the same change", () => {
    const drops: string[] = [];
    for (const p of paths) {
      const now = current[p] ?? { hex: 0, fontSize: 0 };
      const was = baseline.files[p] ?? { hex: 0, fontSize: 0 };
      if (now.hex < was.hex || now.fontSize < was.fontSize) {
        drops.push(
          `${p}: hex ${now.hex} (baseline ${was.hex}), font-size ${now.fontSize} (baseline ${was.fontSize})`,
        );
      }
    }
    expect(
      drops,
      "Lower the baseline in this change: UPDATE_BASELINE=1 pnpm vitest run src/lib/design/off-system.test.ts",
    ).toEqual([]);
  });

  it("prints the totals", () => {
    const totals = Object.values(current).reduce(
      (a, c) => ({ hex: a.hex + c.hex, fontSize: a.fontSize + c.fontSize }),
      { hex: 0, fontSize: 0 },
    );
    console.log(
      `off-system: hex ${totals.hex}, font-size ${totals.fontSize} in ${Object.keys(current).length} files; no rise`,
    );
    expect(Object.keys(current).length).toBeGreaterThan(0);
  });
});

describe("the counter (fixtures)", () => {
  it("a v3-like source with one added raw hex fails against a baseline of 0", () => {
    const clean = `<p style={{ color: "var(--mmg-text)" }}>Sample</p>`;
    const dirty = `<p style={{ color: "var(--mmg-text)", background: "#ff00aa" }}>Sample</p>`;
    expect(countOffSystem(clean).hex).toBe(0);
    expect(countOffSystem(dirty).hex).toBe(1);
    expect(countOffSystem(dirty).hex).toBeGreaterThan(0); // 0 is the baseline of a new file
  });

  it("counts short, long and alpha hex, and not character references or ids", () => {
    expect(
      countOffSystem(
        "color:#fff; border:1px solid #AABBCC; box-shadow:0 0 0 #00000080",
      ).hex,
    ).toBe(3);
    expect(
      countOffSystem('&#169; &#8217; <a href="#contact">x</a> #1 of 3').hex,
    ).toBe(0);
  });

  it("a font size in the token set counts 0", () => {
    expect(countOffSystem("font-size: 17px").fontSize).toBe(0);
    expect(countOffSystem('style={{ fontSize: "19px" }}').fontSize).toBe(0);
    expect(countOffSystem("style={{ fontSize: 16 }}").fontSize).toBe(0);
    expect(countOffSystem("font-size: 1.0625rem").fontSize).toBe(0); // 17px
  });

  it("a font size outside the token set counts 1", () => {
    expect(countOffSystem("font-size: 15px").fontSize).toBe(1);
    expect(countOffSystem('<p className="text-[15px]">x</p>').fontSize).toBe(1);
    expect(countOffSystem("style={{ fontSize: 15 }}").fontSize).toBe(1);
    expect(countOffSystem('style={{ fontSize: "16.5px" }}').fontSize).toBe(1);
    expect(countOffSystem("font-size: 0.9rem").fontSize).toBe(1);
  });

  it("text-[17px] on the token scale counts 0", () => {
    expect(countOffSystem('className="text-[17px]"').fontSize).toBe(0);
  });
});
