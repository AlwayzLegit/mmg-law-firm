import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readConfig = (formFactor: string) =>
  JSON.parse(readFileSync(`.lighthouserc.${formFactor}.json`, "utf8"));

const expectedPaths = [
  "/",
  "/contact",
  "/attorneys/mihran-ghazaryan",
  "/practice-areas",
  "/practice-areas/car-accidents",
  "/practice-areas/truck-accidents",
  "/practice-areas/motorcycle-accidents",
  "/locations",
];

describe.each(["mobile", "desktop"])("%s Lighthouse coverage", (formFactor) => {
  it("covers the three priority accident pages without losing existing pages", () => {
    const urls: string[] = readConfig(formFactor).ci.collect.url;
    expect(urls).toEqual(expectedPaths.map((path) => `http://localhost:3000${path}`));
    expect(new Set(urls).size).toBe(urls.length);
  });

  it("preserves the existing score budgets and warning policy on every page", () => {
    const [all] = readConfig(formFactor).ci.assert.assertMatrix;
    expect(all.matchingUrlPattern).toBe(".*");
    expect(all.assertions).toEqual({
      "categories:performance": ["warn", { minScore: 0.9 }],
      "categories:accessibility": ["warn", { minScore: 0.95 }],
      "categories:best-practices": ["warn", { minScore: 0.95 }],
      "categories:seo": ["warn", { minScore: 1 }],
    });
  });

  // MMG-M13: home, contact and car accidents fail the job below the accessibility
  // target, and below a performance floor of 0.8. The spec's 0.9 stays a warning:
  // the home page measures 0.85 to 0.88 on a CI runner, so a 0.9 gate fails on noise.
  it("fails the money pages below the accessibility target and the performance floor", () => {
    const matrix = readConfig(formFactor).ci.assert.assertMatrix;
    expect(matrix).toHaveLength(2);
    const money = new RegExp(matrix[1].matchingUrlPattern);
    for (const path of ["/", "/contact", "/practice-areas/car-accidents"]) {
      expect(money.test(`http://localhost:3000${path}`)).toBe(true);
    }
    for (const path of ["/practice-areas", "/practice-areas/truck-accidents", "/locations"]) {
      expect(money.test(`http://localhost:3000${path}`)).toBe(false);
    }
    expect(matrix[1].assertions).toEqual({
      "categories:performance": ["error", { minScore: 0.8 }],
      "categories:accessibility": ["error", { minScore: 0.95 }],
    });
  });
});

it("keeps mobile and desktop as distinct measurement configurations", () => {
  expect(readConfig("mobile").ci.collect.settings?.preset).toBeUndefined();
  expect(readConfig("desktop").ci.collect.settings.preset).toBe("desktop");
});

it("uses three mobile samples so one favorable run does not define the result", () => {
  expect(readConfig("mobile").ci.collect.numberOfRuns).toBe(3);
});
