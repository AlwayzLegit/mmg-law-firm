import { describe, expect, it } from "vitest";

import { isNotEnglish, isOldIncident, monthsBefore, sortByRules, type SortInput } from "./sorting-rules";

const NOW = new Date("2026-12-27T12:00:00Z");
const base: SortInput = { fullName: "Pat Example", email: "pat@gmail.com", locale: "en" };
const sort = (over: Partial<SortInput>) => sortByRules({ ...base, ...over }, NOW);
const reasons = (description: string, over: Partial<SortInput> = {}) => sort({ description, ...over }).reasons;

describe("sorting rules: spam or test", () => {
  it("the route's own spam test ends it", () => {
    expect(sort({ automated: true, description: "My father died" })).toEqual({ class: "spam", reasons: ["automated"] });
  });
  it.each([
    [{ fullName: "test" }],
    [{ fullName: "Test User" }],
    [{ fullName: "asdf" }],
    [{ description: "this is a test" }],
    [{ description: "Testing the form." }],
    [{ email: "someone@example.com" }],
    [{ email: "x@mailinator.com" }],
  ])("a test entry: %j", (over) => {
    expect(sort(over)).toEqual({ class: "spam", reasons: ["test_entry"] });
  });
  it("a real person whose message has the word test in it is not spam", () => {
    expect(sort({ description: "I had a blood test after the crash and need help." }).class).toBe("simple");
    expect(sort({ fullName: "Tessa Testa", description: "Rear ended on the 405 yesterday." }).class).toBe("simple");
  });
});

describe("sorting rules: important", () => {
  it("has_attorney", () => {
    expect(sort({ hasAttorney: true, description: "Car accident last week" })).toEqual({ class: "important", reasons: ["has_attorney"] });
  });
  it.each([
    "The insurance says the deadline is next Friday.",
    "I think the statute of limitations is close.",
    "I have a court date in January.",
    "I was served with a summons.",
    "We must file by March.",
    "What is the filing date for my claim?",
  ])("deadline or filing date: %s", (text) => {
    expect(reasons(text)).toContain("deadline");
  });
  it("an incident more than 18 months old, by date or by words", () => {
    expect(monthsBefore(NOW, 18)).toBe("2025-06-27");
    expect(isOldIncident("2025-06-26", "", NOW)).toBe(true);
    expect(isOldIncident("2025-06-27", "", NOW)).toBe(false);
    expect(isOldIncident("2026-12-01", "", NOW)).toBe(false);
    expect(reasons("It happened 2 years ago on the freeway.")).toContain("old_incident");
    expect(reasons("This was 20 months ago.")).toContain("old_incident");
    expect(reasons("The crash was back in 2023.")).toContain("old_incident");
    expect(reasons("It happened 3 months ago.")).not.toContain("old_incident");
    expect(reasons("It happened a year ago.")).not.toContain("old_incident");
  });
  it("a death", () => {
    expect(reasons("My husband passed away after the collision.")).toContain("death");
    expect(reasons("He was killed by a drunk driver.")).toContain("death");
    expect(sort({ practiceArea: "wrongful-death", description: "Please call me." }).reasons).toContain("death");
  });
  it("a minor", () => {
    expect(reasons("My 9 year old was bitten by a dog.")).toContain("minor");
    expect(reasons("My daughter was hurt at daycare.")).toContain("minor");
    expect(reasons("The passenger is a minor.")).toContain("minor");
    expect(reasons("I am 42 years old and was rear ended.")).not.toContain("minor");
  });
  it("a government body", () => {
    expect(reasons("I was hit by a city bus.")).toContain("government");
    expect(reasons("An LAPD officer ran the light and hit me.")).toContain("government");
    expect(reasons("I tripped on a sidewalk owned by the County of Los Angeles.")).toContain("government");
    expect(reasons("A USPS mail truck backed into my car.")).toContain("government");
  });
  it("a matter outside the firm's practice areas (a decline)", () => {
    expect(reasons("I need help with my divorce.")).toContain("outside_practice");
    expect(reasons("Can you help with an immigration visa?")).toContain("outside_practice");
    expect(reasons("My landlord will not return my security deposit.")).toContain("outside_practice");
  });
  it("a message not in English, by its words, its script or the page language", () => {
    expect(isNotEnglish("Tuve un accidente de carro y necesito ayuda con el seguro")).toBe(true);
    expect(isNotEnglish("Ես վթարի եմ ենթարկվել")).toBe(true);
    expect(isNotEnglish("I was in an accident and need a lawyer")).toBe(false);
    expect(reasons("Necesito un abogado para mi accidente de carro, por favor")).toContain("not_english");
    expect(sort({ locale: "es", description: "Car accident last week." }).reasons).toContain("not_english");
  });
  it("lists every reason that applies", () => {
    expect(reasons("My son, age 12, was hit by a school bus 3 years ago and my lawyer missed the deadline.", { hasAttorney: true })).toEqual(
      ["has_attorney", "deadline", "old_incident", "minor", "government"],
    );
  });
});

describe("sorting rules: simple", () => {
  it.each([
    "I was rear ended on the 101 last Tuesday and my neck hurts.",
    "I slipped at a grocery store yesterday.",
    "My boss fired me after I complained about unpaid overtime.",
    "",
  ])("everything else is simple: %s", (text) => {
    expect(sort({ description: text })).toEqual({ class: "simple", reasons: [] });
  });
});
