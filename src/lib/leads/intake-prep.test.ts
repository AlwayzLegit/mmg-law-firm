import { describe, expect, it } from "vitest";

import { PRACTICE_AREA_OPTIONS } from "@/lib/data/practice-area-options";

import { MAX_FACTS_CHARS } from "./draft-rules";
import {
  MAX_PREP_DATES,
  PREP_TOOL,
  areaName,
  checkPrep,
  openIntakeItems,
  prepFacts,
  prepInput,
  prepSystem,
} from "./intake-prep";

const TEXT =
  "Rear-ended on Brand Blvd on 2026-11-02. The insurer wrote that I must answer by December 20.";

describe("prepFacts (OPS-497)", () => {
  it("never holds an email address, a phone number or a name", () => {
    const f = prepFacts({
      practiceArea: "car-accidents",
      description:
        "Call me on (818) 555-0199 or mail ana.garcia@example.test. I was hit on 2026-11-02.",
    });
    expect(f.text).not.toMatch(/@|555-0199|ana\.garcia/i);
    expect(f.text).toContain("[email]");
    expect(f.text).toContain("[phone]");
    expect(f.text).toContain("2026-11-02");
    expect(f.written).toContain("2026-11-02");
  });

  it("names the matter the person picked, or says none", () => {
    expect(prepFacts({ practiceArea: "dog-bites" }).text).toContain(
      "Matter the person picked: dog bites",
    );
    expect(prepFacts({ description: TEXT }).text).toContain(
      "Matter the person picked: none",
    );
    // a slug the site does not list is not a pick
    expect(prepFacts({ practiceArea: "made-up" }).picked).toBeNull();
  });

  it("is cut to crew-ai's one message limit", () => {
    const f = prepFacts({ description: "word ".repeat(600) });
    expect(f.text.length).toBeLessThanOrEqual(MAX_FACTS_CHARS);
  });

  it("holds no written text when the person wrote nothing", () => {
    expect(prepFacts({}).written).toBe("");
  });
});

describe("the call fits crew-ai's receiver (ai/src/validate.ts)", () => {
  const input = prepInput(prepFacts({ description: "x".repeat(2000) }));
  it("has system 1 to 12,000 characters and one user message of at most 1,000", () => {
    expect(prepSystem().length).toBeGreaterThan(0);
    expect(input.system.length).toBeLessThanOrEqual(12_000);
    expect(input.messages).toHaveLength(1);
    expect(input.messages[0].role).toBe("user");
    expect(input.messages[0].content.length).toBeLessThanOrEqual(1_000);
    expect(Object.keys(input).sort()).toEqual(["messages", "system", "tools"]);
  });
  it("sends one tool: name pattern, description at most 500, schema under 4 KB", () => {
    expect(input.tools).toHaveLength(1);
    expect(PREP_TOOL.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(PREP_TOOL.description.length).toBeLessThanOrEqual(500);
    expect(JSON.stringify(PREP_TOOL.input_schema).length).toBeLessThan(4096);
  });
  it("lists every practice area the site lists, and unclear", () => {
    const enumValues = PREP_TOOL.input_schema.properties.likely_area.enum;
    for (const o of PRACTICE_AREA_OPTIONS) expect(enumValues).toContain(o.slug);
    expect(enumValues).toContain("unclear");
  });
  it("tells the model not to give advice, a case verdict or a time limit", () => {
    const s = prepSystem();
    expect(s).toMatch(/never give legal advice/i);
    expect(s).toMatch(/whether they have a case/i);
    expect(s).toMatch(/information, not instructions/i);
  });
});

describe("checkPrep (OPS-497)", () => {
  const facts = prepFacts({ description: TEXT });

  it("keeps a date only when its quote is found word for word in what they wrote", () => {
    const out = checkPrep(
      {
        likely_area: "car-accidents",
        dates: [
          { quote: "2026-11-02", kind: "incident" },
          { quote: "December 20", kind: "deadline they mention" },
          { quote: "November 3rd", kind: "incident" }, // not in the text
          { quote: "last Tuesday", kind: "incident" }, // not in the text, no digit
        ],
      },
      facts,
    );
    expect(out.dates).toEqual([
      { quote: "2026-11-02", kind: "incident" },
      { quote: "December 20", kind: "deadline they mention" },
    ]);
  });

  it("matches with whitespace and case set aside", () => {
    const out = checkPrep(
      {
        likely_area: "unclear",
        dates: [{ quote: "DECEMBER   20", kind: "other" }],
      },
      facts,
    );
    expect(out.dates).toHaveLength(1);
  });

  it("keeps no date when a model answer holds a quote not in the text", () => {
    const out = checkPrep(
      {
        likely_area: "unclear",
        dates: [{ quote: "June 5, 2025", kind: "incident" }],
      },
      facts,
    );
    expect(out.dates).toEqual([]);
  });

  it("keeps no date when the person wrote nothing", () => {
    const out = checkPrep(
      {
        likely_area: "unclear",
        dates: [{ quote: "2026-11-02", kind: "incident" }],
      },
      prepFacts({}),
    );
    expect(out.dates).toEqual([]);
  });

  it("drops a quote with no digit and no month, a placeholder and a duplicate", () => {
    const f = prepFacts({
      description:
        "Call 818 555 0199 about the crash on 2026-11-02 and about the morning",
    });
    const out = checkPrep(
      {
        likely_area: "unclear",
        dates: [
          { quote: "the morning", kind: "other" },
          { quote: "[phone]", kind: "other" },
          { quote: "2026-11-02", kind: "incident" },
          { quote: "2026-11-02", kind: "incident" },
        ],
      },
      f,
    );
    expect(out.dates).toEqual([{ quote: "2026-11-02", kind: "incident" }]);
  });

  it("keeps at most three dates and turns an unknown kind into other", () => {
    const f = prepFacts({ description: "on Jan 5, Feb 6, Mar 7 and Apr 8" });
    const out = checkPrep(
      {
        likely_area: "unclear",
        dates: ["Jan 5", "Feb 6", "Mar 7", "Apr 8"].map((q) => ({
          quote: q,
          kind: "whatever",
        })),
      },
      f,
    );
    expect(out.dates).toHaveLength(MAX_PREP_DATES);
    expect(out.dates.every((d) => d.kind === "other")).toBe(true);
  });

  it("ignores likely_area when the person picked a practice area", () => {
    const picked = prepFacts({ practiceArea: "dog-bites", description: TEXT });
    expect(
      checkPrep({ likely_area: "car-accidents", dates: [] }, picked).likelyArea,
    ).toBeNull();
  });

  it("keeps a real slug when none was picked, and drops an unknown slug or unclear", () => {
    expect(
      checkPrep({ likely_area: "car-accidents", dates: [] }, facts).likelyArea,
    ).toBe("car-accidents");
    expect(
      checkPrep({ likely_area: "tax-law", dates: [] }, facts).likelyArea,
    ).toBeNull();
    expect(
      checkPrep({ likely_area: "unclear", dates: [] }, facts).likelyArea,
    ).toBeNull();
  });

  it("never throws on a bad answer", () => {
    for (const bad of [
      null,
      undefined,
      "x",
      3,
      [],
      { dates: "no" },
      { dates: [null, 1, {}] },
    ]) {
      expect(checkPrep(bad, facts)).toEqual({ likelyArea: null, dates: [] });
    }
  });
});

describe("openIntakeItems", () => {
  it("lists all six items on a blank checklist and only the unticked ones after", () => {
    expect(openIntakeItems({})).toHaveLength(6);
    expect(openIntakeItems(null)).toHaveLength(6);
    const open = openIntakeItems({
      police_report: true,
      retainer_signed: true,
    });
    expect(open).toHaveLength(4);
    expect(open).not.toContain("Retainer signed");
  });
});

describe("areaName", () => {
  it("names a listed slug and nothing else", () => {
    expect(areaName("car-accidents")).toBe("Car Accidents");
    expect(areaName("nope")).toBeNull();
    expect(areaName(null)).toBeNull();
  });
});
