import { describe, expect, it } from "vitest";

import { csvCell } from "./csv";

// Audit MMG-M6: the leads export must not hand a formula to a spreadsheet.
describe("csvCell", () => {
  it("leaves ordinary text, numbers and empty values as they were", () => {
    expect(csvCell("Jane Doe")).toBe("Jane Doe");
    expect(csvCell(42)).toBe("42");
    expect(csvCell(true)).toBe("true");
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell("")).toBe("");
  });

  it("still quotes commas, quotes and line breaks", () => {
    expect(csvCell("Doe, Jane")).toBe('"Doe, Jane"');
    expect(csvCell('She said "stop"')).toBe('"She said ""stop"""');
    expect(csvCell("line one\nline two")).toBe('"line one\nline two"');
  });

  it("puts a single quote before a cell a spreadsheet would run as a formula", () => {
    expect(csvCell("=HYPERLINK(\"https://example.com\",\"x\")")).toBe(
      '"\'=HYPERLINK(""https://example.com"",""x"")"',
    );
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+1+1")).toBe("'+1+1");
    expect(csvCell("-1+1")).toBe("'-1+1");
    expect(csvCell("@SUM(A1:A9)")).toBe("'@SUM(A1:A9)");
  });

  it("also when the formula hides behind spaces, a tab or a line break", () => {
    expect(csvCell("  =1+1")).toBe("'  =1+1");
    expect(csvCell("\t=1+1")).toBe("'\t=1+1");
    expect(csvCell("\r=1+1")).toBe('"\'\r=1+1"');
    expect(csvCell("\n@cmd")).toBe('"\'\n@cmd"');
    expect(csvCell("\tplain")).toBe("'\tplain");
  });

  it("leaves a phone number in E.164 form and a signed number alone", () => {
    expect(csvCell("+13105550100")).toBe("+13105550100");
    expect(csvCell("-12.5")).toBe("-12.5");
    expect(csvCell(-3)).toBe("-3");
    // Not a plain number: a formula that starts like one.
    expect(csvCell("+1310555|cmd")).toBe("'+1310555|cmd");
    expect(csvCell("-2+3")).toBe("'-2+3");
  });

  it("does not touch a sign or an at sign in the middle of a value", () => {
    expect(csvCell("jane@example.com")).toBe("jane@example.com");
    expect(csvCell("rear-end crash")).toBe("rear-end crash");
    expect(csvCell("a=b")).toBe("a=b");
  });
});
