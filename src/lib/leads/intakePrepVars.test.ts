import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Wrangler = {
  vars?: Record<string, string>;
  env?: { staging?: { vars?: Record<string, string> } };
};

function wrangler(): Wrangler {
  // wrangler.jsonc allows comments; strip them before parsing.
  const raw = readFileSync("wrangler.jsonc", "utf8")
    .split("\n")
    .map((l) => l.replace(/^\s*\/\/.*$/, ""))
    .join("\n");
  return JSON.parse(raw) as Wrangler;
}

// OPS-497: intake prep ships on in staging only. Production makes no model call for it until the
// owner turns it on, and that is one line here.
describe("the intake prep flag in wrangler.jsonc (OPS-497)", () => {
  const w = wrangler();
  it("is 1 in the staging vars", () => {
    expect(w.env?.staging?.vars?.LEAD_INTAKE_PREP).toBe("1");
  });
  it("is not on in production", () => {
    expect(w.vars?.LEAD_INTAKE_PREP === "1").toBe(false);
  });
});
