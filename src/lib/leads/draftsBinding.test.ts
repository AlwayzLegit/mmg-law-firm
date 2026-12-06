import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Service = { binding: string; service?: string; entrypoint?: string };
type Wrangler = {
  services?: Service[];
  env?: { staging?: { services?: Service[] } };
};

function wrangler(): Wrangler {
  // wrangler.jsonc allows comments; strip them before parsing.
  const raw = readFileSync("wrangler.jsonc", "utf8")
    .split("\n")
    .map((l) => l.replace(/^\s*\/\/.*$/, ""))
    .join("\n");
  return JSON.parse(raw) as Wrangler;
}

describe("the reply drafts binding (OPS-379)", () => {
  const w = wrangler();
  it.each([
    ["production", w.services],
    ["staging", w.env?.staging?.services],
  ])(
    "%s binds CREW_AI_DRAFTS to crew-ai's MmgLawDrafts entry, beside LEADS",
    (_n, services) => {
      expect(services).toEqual(
        expect.arrayContaining([
          {
            binding: "CREW_AI_DRAFTS",
            service: "crew-ai",
            entrypoint: "MmgLawDrafts",
          },
          {
            binding: "LEADS",
            service: "crew-intake",
            entrypoint: "MmgLawIntake",
          },
        ]),
      );
    },
  );
});
