import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SOURCE = readFileSync(
  join(ROOT, "src/components/layout/root-document.tsx"),
  "utf8",
);

describe("Libre Baskerville is self-hosted (OPS-590)", () => {
  it("no longer comes from next/font/google", () => {
    expect(SOURCE).not.toMatch(/Libre_Baskerville/);
    expect(SOURCE).toContain('from "next/font/local"');
  });

  it("keeps the --font-libre variable, display optional and preload on", () => {
    expect(SOURCE).toContain('variable: "--font-libre"');
    expect(SOURCE).toContain('display: "optional"');
    expect(SOURCE).toContain("preload: true");
    expect(SOURCE).toContain('adjustFontFallback: "Times New Roman"');
  });

  it.each([
    ["libre-baskerville-latin-400-normal.woff2", "400"],
    ["libre-baskerville-latin-700-normal.woff2", "700"],
  ])(
    "ships %s for weight %s, smaller than the 34 KB variable file",
    (file, weight) => {
      const path = join(ROOT, "src/app/fonts", file);
      expect(existsSync(path)).toBe(true);
      expect(SOURCE).toContain(`app/fonts/${file}`);
      expect(SOURCE).toContain(`weight: "${weight}"`);
      expect(statSync(path).size).toBeLessThan(33_852);
    },
  );

  it("keeps the font licence beside the files", () => {
    const licence = join(ROOT, "src/app/fonts/LibreBaskerville-OFL.txt");
    expect(existsSync(licence)).toBe(true);
    expect(readFileSync(licence, "utf8")).toContain("SIL Open Font License");
  });
});
