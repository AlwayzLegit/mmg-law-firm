import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SOURCE = readFileSync(
  join(ROOT, "src/components/layout/root-document.tsx"),
  "utf8",
);

// OPS-590 step 5 self-hosted the two Libre Baskerville weights as static
// files (41.6 KB together). Google serves one variable file (34 KB) for both
// weights, so fewer bytes before first paint win and step 5 was undone. This
// guards the state that stayed.
describe("Libre Baskerville comes from next/font/google as one file (OPS-590)", () => {
  it("is called from next/font/google, not next/font/local", () => {
    expect(SOURCE).toMatch(
      /import \{[^}]*Libre_Baskerville[^}]*\} from "next\/font\/google"/,
    );
    expect(SOURCE).not.toContain("next/font/local");
    expect(SOURCE).toContain("Libre_Baskerville({");
  });

  it("keeps the --font-libre variable, both weights, display optional and preload on", () => {
    expect(SOURCE).toContain('variable: "--font-libre"');
    expect(SOURCE).toContain('weight: ["400", "700"]');
    expect(SOURCE).toContain('display: "optional"');
    expect(SOURCE).not.toMatch(/Libre_Baskerville\(\{[^}]*preload: false/);
  });

  it("leaves no self-hosted Libre file under src/app/fonts", () => {
    for (const f of [
      "libre-baskerville-latin-400-normal.woff2",
      "libre-baskerville-latin-700-normal.woff2",
      "LibreBaskerville-OFL.txt",
    ]) {
      expect(existsSync(join(ROOT, "src/app/fonts", f))).toBe(false);
    }
  });
});
