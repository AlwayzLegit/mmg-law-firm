import { describe, expect, it } from "vitest";

import {
  buildConversionRows,
  CONVERSION_HEADER,
  formatConversionTime,
  monthBounds,
  previousMonth,
  toCsv,
  type ConversionLead,
  type StatusChange,
} from "./offline-conversions";

const MONTH = "2026-12";
const lead = (over: Partial<ConversionLead> = {}): ConversionLead => ({
  id: "lead-1",
  gclid: "Cj0KCQ-abc",
  status: "signed",
  merged_into: null,
  ...over,
});
const change = (
  to: string,
  ts: string,
  entity_id: string | null = "lead-1",
): StatusChange => ({ entity_id, diff: { to }, ts });

describe("Google Ads offline conversion file (OPS-662)", () => {
  it("header is exactly the three columns", () => {
    expect(CONVERSION_HEADER).toEqual([
      "Google Click ID",
      "Conversion Name",
      "Conversion Time",
    ]);
    expect(toCsv([]).split("\r\n")[0]).toBe(
      "Google Click ID,Conversion Name,Conversion Time",
    );
  });

  it("leaves out a lead without a click id", () => {
    const rows = buildConversionRows(
      [change("signed", "2026-12-05T10:00:00.000Z")],
      [lead({ gclid: null }), lead({ id: "lead-1", gclid: "  " })],
      MONTH,
    );
    expect(rows).toEqual([]);
  });

  it("leaves out spam and merged leads", () => {
    const changes = [
      change("signed", "2026-12-05T10:00:00.000Z", "a"),
      change("signed", "2026-12-05T11:00:00.000Z", "b"),
    ];
    const rows = buildConversionRows(
      changes,
      [
        lead({ id: "a", status: "spam" }),
        lead({ id: "b", merged_into: "other" }),
      ],
      MONTH,
    );
    expect(rows).toEqual([]);
  });

  it("qualified then signed in one month gives two rows, in time order", () => {
    const rows = buildConversionRows(
      [
        change("signed", "2026-12-20T09:30:00.000Z"),
        change("qualified", "2026-12-10T08:00:00.000Z"),
      ],
      [lead()],
      MONTH,
    );
    expect(rows.map((r) => r.name)).toEqual([
      "Qualified enquiry",
      "Signed case",
    ]);
    expect(rows[0].time).toBe("2026-12-10 08:00:00+0000");
  });

  it("a second change to signed gives one row, the first", () => {
    const rows = buildConversionRows(
      [
        change("signed", "2026-12-22T09:30:00.000Z"),
        change("signed", "2026-12-12T09:30:00.000Z"),
      ],
      [lead()],
      MONTH,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].time).toBe("2026-12-12 09:30:00+0000");
  });

  it("a lead that reached signed without qualified gets only Signed case", () => {
    const rows = buildConversionRows(
      [change("signed", "2026-12-12T09:30:00.000Z")],
      [lead()],
      MONTH,
    );
    expect(rows.map((r) => r.name)).toEqual(["Signed case"]);
  });

  it("leaves out a change outside the month (UTC bounds)", () => {
    const rows = buildConversionRows(
      [
        change("signed", "2026-11-30T23:59:59.999Z"),
        change("qualified", "2027-01-01T00:00:00.000Z"),
      ],
      [lead()],
      MONTH,
    );
    expect(rows).toEqual([]);
    expect(monthBounds("2026-12")).toEqual({
      start: "2026-12-01T00:00:00.000Z",
      end: "2027-01-01T00:00:00.000Z",
    });
    expect(monthBounds("2026-13")).toBeNull();
    expect(monthBounds("December")).toBeNull();
  });

  it("ignores other statuses and changes without a lead id", () => {
    const rows = buildConversionRows(
      [
        change("contacted", "2026-12-05T10:00:00.000Z"),
        change("signed", "2026-12-06T10:00:00.000Z", null),
      ],
      [lead()],
      MONTH,
    );
    expect(rows).toEqual([]);
  });

  it("writes the time as yyyy-MM-dd HH:mm:ss+0000", () => {
    expect(formatConversionTime("2026-12-14T20:44:05.123Z")).toBe(
      "2026-12-14 20:44:05+0000",
    );
    expect(formatConversionTime("not a time")).toBeNull();
  });

  it("quotes a click id that starts with = (csvCell)", () => {
    const csv = toCsv([
      {
        gclid: "=HYPERLINK(1)",
        name: "Signed case",
        time: "2026-12-01 00:00:00+0000",
      },
    ]);
    expect(csv.split("\r\n")[1]).toBe(
      "'=HYPERLINK(1),Signed case,2026-12-01 00:00:00+0000",
    );
  });

  it("previousMonth is the UTC month before now", () => {
    expect(previousMonth(new Date("2026-12-14T20:00:00Z"))).toBe("2026-11");
    expect(previousMonth(new Date("2027-01-02T00:00:00Z"))).toBe("2026-12");
  });
});
