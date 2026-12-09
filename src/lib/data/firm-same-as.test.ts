import { describe, expect, it } from "vitest";
import { FIRM_PROFILES } from "@/lib/constants";
import {
  attorneySameAs,
  firmSameAs,
  type FirmSettings,
} from "@/lib/data/firm-settings";

const base: FirmSettings = {
  founded_year: 2018,
  yelp_url: null,
  super_lawyers_url: null,
  homepage_faqs: [],
};

describe("JSON-LD sameAs", () => {
  it("lists every firm profile once, DB values first", () => {
    const urls = firmSameAs({
      ...base,
      yelp_url: "https://www.yelp.com/biz/mmg-law-firm-glendale/",
    });
    expect(urls[0]).toBe("https://www.yelp.com/biz/mmg-law-firm-glendale/");
    expect(urls.filter((u) => u.includes("yelp.com"))).toHaveLength(1);
    expect(urls).toContain("https://maps.google.com/?cid=1984579729672956329");
    expect(urls).toHaveLength(FIRM_PROFILES.firm.length);
  });

  it("lets an admin-saved Yelp or Super Lawyers URL replace the built-in one", () => {
    const urls = firmSameAs({
      ...base,
      yelp_url: "https://www.yelp.com/biz/mmg-law-firm-new",
      super_lawyers_url: "https://profiles.superlawyers.com/firm/new.html",
    });
    expect(urls.filter((u) => u.includes("yelp.com"))).toEqual([
      "https://www.yelp.com/biz/mmg-law-firm-new",
    ]);
    expect(urls.filter((u) => u.includes("superlawyers.com"))).toEqual([
      "https://profiles.superlawyers.com/firm/new.html",
    ]);
    expect(urls).toContain("https://maps.google.com/?cid=1984579729672956329");
  });

  it("keeps the attorney's own profiles on the Person node", () => {
    const urls = attorneySameAs();
    expect(urls).toContain(
      "https://apps.calbar.ca.gov/attorney/Licensee/Detail/311455",
    );
    expect(urls.some((u) => u.includes("/lawfirm/"))).toBe(false);
  });

  it("uses only https profile URLs", () => {
    for (const u of [...FIRM_PROFILES.firm, ...FIRM_PROFILES.attorney]) {
      expect(u.startsWith("https://")).toBe(true);
    }
  });
});
