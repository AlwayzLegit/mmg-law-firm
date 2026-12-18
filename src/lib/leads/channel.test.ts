import { describe, expect, it } from "vitest";

import { channelFor } from "./channel";

describe("channelFor (OPS-661)", () => {
  it("says Google Ads for a lead with a gclid", () => {
    expect(channelFor({ gclid: "test123" })).toBe("Google Ads");
  });
  it("says Google Ads for a gbraid in the landing address", () => {
    expect(
      channelFor({ landing_url: "https://www.mmg-lawfirm.com/?gbraid=abc" }),
    ).toBe("Google Ads");
  });
  it("says Google Ads for a wbraid in the landing address", () => {
    expect(
      channelFor({
        landing_url: "https://www.mmg-lawfirm.com/car-accident/?x=1&wbraid=abc",
      }),
    ).toBe("Google Ads");
  });
  it("says Google Ads for utm_source google with cpc or ppc, in any case", () => {
    expect(channelFor({ utm_source: "google", utm_medium: "cpc" })).toBe(
      "Google Ads",
    );
    expect(channelFor({ utm_source: "Google", utm_medium: "PPC" })).toBe(
      "Google Ads",
    );
  });
  it("says nothing for google organic", () => {
    expect(
      channelFor({ utm_source: "google", utm_medium: "organic" }),
    ).toBeNull();
  });
  it("says nothing for bing cpc", () => {
    expect(channelFor({ utm_source: "bing", utm_medium: "cpc" })).toBeNull();
  });
  it("says nothing for an empty lead, empty values and an empty braid", () => {
    expect(channelFor({})).toBeNull();
    expect(
      channelFor({
        gclid: "  ",
        utm_source: null,
        utm_medium: null,
        landing_url: "https://www.mmg-lawfirm.com/?gbraid=",
      }),
    ).toBeNull();
  });
  it("never throws on a malformed landing address", () => {
    expect(channelFor({ landing_url: "http://[bad" })).toBeNull();
    expect(channelFor({ landing_url: "%%%" })).toBeNull();
  });
});
