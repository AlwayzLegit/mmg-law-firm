import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { makesShortFeeClaim, withCostsDisclosure } from "./fee-claim";

describe("no fee claim names costs (B&P 6157.2(d), OPS-667)", () => {
  it.each([
    ["Free consultation. No fee unless we win.", "Free consultation. No attorney fees or case costs unless we win."],
    ["bilingual counsel, no fee unless we win.", "bilingual counsel, no attorney fees or case costs unless we win."],
    ["No fee unless we win your case.", "No attorney fees or case costs unless we win your case."],
    ["so there is no fee unless we win", "so there are no attorney fees or case costs unless we win"],
    ["no fees unless we recover for you", "no attorney fees or case costs unless we recover for you"],
  ])("%s", (input, output) => {
    expect(withCostsDisclosure(input)).toBe(output);
    expect(makesShortFeeClaim(withCostsDisclosure(input))).toBe(false);
  });

  it("leaves other text and empty values as they are", () => {
    expect(withCostsDisclosure("No recovery, no attorney fees or case expenses.")).toBe(
      "No recovery, no attorney fees or case expenses.",
    );
    expect(withCostsDisclosure(null)).toBeNull();
    expect(withCostsDisclosure("")).toBe("");
  });

  it("is safe to apply twice", () => {
    const once = withCostsDisclosure("No fee unless we win.");
    expect(withCostsDisclosure(once)).toBe(once);
  });

  it("covers every short claim in the seeded location pages", () => {
    const seed = readFileSync("supabase/migrations/0014_seed_car_accident_location_pages.sql", "utf8");
    expect(makesShortFeeClaim(seed)).toBe(true);
    expect(makesShortFeeClaim(withCostsDisclosure(seed))).toBe(false);
  });
  it("runs every stored county, city and location text field through it", () => {
    // Fresno County's local_stats_md kept the short claim live because the
    // county mapper skipped that field (found on production Dec 15).
    const src = readFileSync("src/lib/data/queries.ts", "utf8");
    const county = src.slice(src.indexOf("function disclosedCounty"), src.indexOf("export async function getPublishedCounties"));
    for (const field of ["intro_md", "local_stats_md", "meta_description"]) {
      expect(county).toContain(`${field}: withCostsDisclosure(row.${field}`);
    }
    for (const field of ["intro_md", "local_stats_md", "meta_description", "local_angle_md"]) {
      expect(src).toContain(`${field}: withCostsDisclosure(row.${field}`);
    }
  });
});
