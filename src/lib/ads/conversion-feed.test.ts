import { describe, expect, it } from "vitest";

import {
  ADS_CONVERSION_NAME,
  conversionTime,
  renderConversionCsv,
} from "./conversion-feed";

describe("Google Ads lead feed file", () => {
  it("writes the stored time in UTC with its offset, and refuses a broken one", () => {
    expect(conversionTime("2026-12-14T17:05:09.123Z")).toBe(
      "2026-12-14 17:05:09+0000",
    );
    // A Postgres value with its own offset lands on the same instant.
    expect(conversionTime("2026-12-14T09:05:09-08:00")).toBe(
      "2026-12-14 17:05:09+0000",
    );
    expect(conversionTime("not a date")).toBeNull();
  });

  it("starts with the header line and holds one line per conversion", () => {
    const csv = renderConversionCsv([
      { gclid: "Cj0KCQiA_test-1", convertedAt: "2026-12-14 17:05:09+0000" },
      { gclid: "EAIaIQobChMI_test2", convertedAt: "2026-12-15 01:00:00+0000" },
    ]);
    expect(csv).toBe(
      "Google Click ID,Conversion Name,Conversion Time\r\n" +
        `Cj0KCQiA_test-1,${ADS_CONVERSION_NAME},2026-12-14 17:05:09+0000\r\n` +
        `EAIaIQobChMI_test2,${ADS_CONVERSION_NAME},2026-12-15 01:00:00+0000\r\n`,
    );
  });

  it("is a header line alone when nothing came from an ad", () => {
    expect(renderConversionCsv([])).toBe(
      "Google Click ID,Conversion Name,Conversion Time\r\n",
    );
  });

  it("keeps a conversion name that needs no quoting in a CSV cell", () => {
    expect(ADS_CONVERSION_NAME).not.toMatch(/[",\r\n]/);
  });
});
