import { describe, expect, it } from "vitest";

import { detectSpam } from "./intake";
import { looksAutomated } from "./spam-signal";

// The browser and the server must agree, or the lead count drifts from the leads.
describe("spam signal shared by the form and the API", () => {
  it.each([
    { honeypot: "x" },
    { company: "Acme" },
    { elapsedMs: 100 },
    { honeypot: "", elapsedMs: 5000 },
    {},
    { elapsedMs: Number.NaN },
  ])("matches detectSpam for %j", (input) => {
    expect(looksAutomated(input)).toBe(detectSpam({ fullName: "Jane Doe", ...input }));
  });
});
