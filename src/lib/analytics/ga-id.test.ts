import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { gaMeasurementId } from "./ga-id";

const read = (path: string) =>
  readFileSync(join(process.cwd(), "src", path), "utf8");

describe("gaMeasurementId", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns the id the build was given", () => {
    vi.stubEnv("NEXT_PUBLIC_GA_ID", " G-TESTONLY ");
    expect(gaMeasurementId()).toBe("G-TESTONLY");
  });

  it("is empty when the build has none, so nothing loads", () => {
    vi.stubEnv("NEXT_PUBLIC_GA_ID", "");
    expect(gaMeasurementId()).toBe("");
  });

  // Next only fills in the literal text at build time. The running Worker has
  // no such variable, so any other way of reading it is empty on every page
  // the Worker renders again.
  it("is read by its literal name, and not through the parsed env", () => {
    expect(read("lib/analytics/ga-id.ts")).toMatch(
      /return \(process\.env\.NEXT_PUBLIC_GA_ID \?\? ""\)/,
    );
    expect(read("lib/env.ts")).not.toMatch(/^\s*NEXT_PUBLIC_GA_ID:/m);
    for (const file of [
      "components/layout/root-document.tsx",
      "app/global-not-found.tsx",
    ]) {
      expect(read(file)).toContain("gaId={gaMeasurementId()}");
    }
  });
});
