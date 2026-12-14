import { describe, expect, it } from "vitest";

import {
  ATTRIBUTION_STORAGE_KEY,
  ATTRIBUTION_TTL_MS,
  SHARING_OPT_OUT_KEY,
  campaignFromUrl,
  captureFirstTouch,
  channelOf,
  resolveAttribution,
  sharingOptedOut,
  withoutGoogleClickId,
} from "./attribution";
import { GA_OPT_OUT_KEY } from "./google-init";

function memStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const SITE = "https://www.mmg-lawfirm.com";

describe("campaignFromUrl", () => {
  it("reads utm params and folds click ids into source/medium", () => {
    expect(
      campaignFromUrl(`${SITE}/guide?utm_source=google&utm_campaign=brand&gclid=abc`),
    ).toEqual({
      utm_source: "google",
      utm_medium: "cpc",
      utm_campaign: "brand",
      gclid: "abc",
    });
    expect(campaignFromUrl(`${SITE}/?fbclid=zzz`)).toEqual({
      utm_source: "facebook",
      utm_medium: "social",
    });
    expect(campaignFromUrl("not a url")).toEqual({});
  });
});

describe("captureFirstTouch / resolveAttribution", () => {
  it("keeps the landing page and external referrer through to the contact page", () => {
    const storage = memStorage();
    const t0 = 1_000_000;
    captureFirstTouch({
      url: `${SITE}/practice-areas/car-accidents?utm_source=google&utm_medium=cpc&gclid=g1`,
      referrer: "https://www.google.com/",
      storage,
      now: t0,
    });
    // Internal navigation to /contact: no params, internal referrer.
    captureFirstTouch({
      url: `${SITE}/contact`,
      referrer: `${SITE}/practice-areas/car-accidents`,
      storage,
      now: t0 + 60_000,
    });
    const a = resolveAttribution({
      url: `${SITE}/contact`,
      referrer: `${SITE}/practice-areas/car-accidents`,
      storage,
      now: t0 + 60_000,
    });
    expect(a.utm_source).toBe("google");
    expect(a.gclid).toBe("g1");
    expect(a.referrer).toBe("https://www.google.com/");
    expect(a.landing_url).toContain("/practice-areas/car-accidents");
    expect(a.source_url).toBe(`${SITE}/contact`);
  });

  it("ignores same-site referrers and reports direct visits as such", () => {
    const storage = memStorage();
    captureFirstTouch({ url: `${SITE}/`, referrer: "", storage, now: 1 });
    const a = resolveAttribution({ url: `${SITE}/contact`, referrer: `${SITE}/`, storage, now: 2 });
    expect(a.referrer).toBeUndefined();
    expect(a.utm_source).toBeUndefined();
    expect(channelOf(a)).toBe("Direct");
  });

  it("lets a later paid click replace the stored first touch", () => {
    const storage = memStorage();
    captureFirstTouch({ url: `${SITE}/`, referrer: "https://t.co/x", storage, now: 1 });
    captureFirstTouch({
      url: `${SITE}/?utm_source=bing&utm_medium=cpc`,
      referrer: "https://www.bing.com/",
      storage,
      now: 2,
    });
    const a = resolveAttribution({ url: `${SITE}/contact`, referrer: "", storage, now: 3 });
    expect(a.utm_source).toBe("bing");
    expect(a.referrer).toBe("https://www.bing.com/");
  });

  it("expires the stored touch after the TTL", () => {
    const storage = memStorage();
    captureFirstTouch({ url: `${SITE}/?utm_source=x`, referrer: "", storage, now: 0 });
    const a = resolveAttribution({
      url: `${SITE}/contact`,
      referrer: "",
      storage,
      now: ATTRIBUTION_TTL_MS + 1,
    });
    expect(a.utm_source).toBeUndefined();
    expect(storage.getItem(ATTRIBUTION_STORAGE_KEY)).toBeNull();
  });
});

describe("a visitor who opted out of sharing keeps their click id to themselves", () => {
  const AD_URL = `${SITE}/practice-areas/car-accidents?gclid=Cj0KCQiA_click`;

  it("reads Global Privacy Control and the Google Analytics opt-out, nothing else", () => {
    expect(SHARING_OPT_OUT_KEY).toBe(GA_OPT_OUT_KEY);
    expect(sharingOptedOut({ globalPrivacyControl: true })).toBe(true);
    expect(sharingOptedOut({ globalPrivacyControl: false })).toBe(false);
    expect(sharingOptedOut({ globalPrivacyControl: "1" })).toBe(false);
    expect(sharingOptedOut({})).toBe(false);
    const storage = memStorage();
    expect(sharingOptedOut({ storage })).toBe(false);
    storage.setItem(SHARING_OPT_OUT_KEY, "1");
    expect(sharingOptedOut({ storage })).toBe(true);
    expect(
      sharingOptedOut({
        storage: {
          getItem: () => {
            throw new Error("blocked");
          },
        },
      }),
    ).toBe(false);
  });

  it("removes Google's click ids from an address and leaves the rest alone", () => {
    expect(
      withoutGoogleClickId(`${SITE}/guide?utm_campaign=cv&gclid=abc&gbraid=d&wbraid=e#top`),
    ).toBe(`${SITE}/guide?utm_campaign=cv#top`);
    expect(withoutGoogleClickId(`${SITE}/guide?gclid=abc`)).toBe(`${SITE}/guide`);
    expect(withoutGoogleClickId(`${SITE}/contact?a=1`)).toBe(`${SITE}/contact?a=1`);
    expect(withoutGoogleClickId("not a url")).toBe("not a url");
  });

  it("neither keeps nor submits the click id, and still names the channel", () => {
    const storage = memStorage();
    const touch = captureFirstTouch({
      url: AD_URL,
      referrer: "https://www.google.com/",
      storage,
      now: 1000,
      omitClickId: true,
    });
    expect(touch.gclid).toBeUndefined();
    expect(storage.getItem(ATTRIBUTION_STORAGE_KEY)).not.toContain("Cj0KCQiA_click");
    const a = resolveAttribution({
      url: `${SITE}/contact`,
      referrer: "",
      storage,
      now: 2000,
      omitClickId: true,
    });
    expect(a.gclid).toBeUndefined();
    expect(JSON.stringify(a)).not.toContain("Cj0KCQiA_click");
    expect(a.landing_url).toBe(`${SITE}/practice-areas/car-accidents`);
    expect(a.utm_source).toBe("google");
    expect(a.utm_medium).toBe("cpc");
    expect(channelOf(a)).toBe("Google Ads");
  });

  it("drops a click id kept before the visitor opted out", () => {
    const storage = memStorage();
    captureFirstTouch({ url: AD_URL, referrer: "", storage, now: 1000 });
    expect(storage.getItem(ATTRIBUTION_STORAGE_KEY)).toContain("Cj0KCQiA_click");

    // Submitting straight away: the stored click id is not sent.
    expect(
      resolveAttribution({
        url: `${SITE}/contact`,
        referrer: "",
        storage,
        now: 2000,
        omitClickId: true,
      }).gclid,
    ).toBeUndefined();
    // On the form page itself, an ad link's click id is not sent either,
    // in its own field or inside the two page addresses.
    expect(
      JSON.stringify(
        resolveAttribution({ url: AD_URL, referrer: "", storage, now: 2000, omitClickId: true }),
      ),
    ).not.toContain("Cj0KCQiA_click");

    // The next page view removes it from storage and keeps the rest.
    const kept = captureFirstTouch({
      url: `${SITE}/contact`,
      referrer: "",
      storage,
      now: 3000,
      omitClickId: true,
    });
    expect(kept.gclid).toBeUndefined();
    expect(kept.utm_source).toBe("google");
    expect(kept.captured_at).toBe(1000);
    expect(storage.getItem(ATTRIBUTION_STORAGE_KEY)).not.toContain("Cj0KCQiA_click");
  });

  it("changes nothing for a visitor who did not opt out", () => {
    const storage = memStorage();
    captureFirstTouch({ url: AD_URL, referrer: "", storage, now: 1000 });
    expect(
      resolveAttribution({ url: `${SITE}/contact`, referrer: "", storage, now: 2000 }).gclid,
    ).toBe("Cj0KCQiA_click");
  });
});

describe("channelOf", () => {
  it("classifies by click id, medium, source, then referrer", () => {
    expect(channelOf({ gclid: "x" })).toBe("Google Ads");
    expect(channelOf({ utm_source: "google", utm_medium: "cpc" })).toBe("Google Ads");
    expect(channelOf({ utm_source: "bing", utm_medium: "cpc" })).toBe("Paid Search");
    expect(channelOf({ utm_source: "facebook", utm_medium: "paid-social" })).toBe("Paid Social");
    expect(channelOf({ utm_medium: "email" })).toBe("Email");
    expect(channelOf({ referrer: "https://www.google.com/" })).toBe("Google Organic");
    expect(channelOf({ referrer: "https://duckduckgo.com/" })).toBe("Other Search");
    expect(channelOf({ utm_source: "bing", utm_medium: "organic" })).toBe("Other Search");
    expect(channelOf({ referrer: "https://m.facebook.com/" })).toBe("Social");
    expect(channelOf({ referrer: "https://www.yelp.com/biz/x" })).toBe("Social");
    expect(channelOf({ referrer: "https://avvo.com/x" })).toBe("Referral");
    expect(channelOf({ utm_source: "avvo" })).toBe("Referral");
    expect(channelOf({})).toBe("Direct");
    expect(channelOf({ referrer: "garbage" })).toBe("Direct");
  });
});
