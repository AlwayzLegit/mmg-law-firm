import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));

import { ADS_FEED_USERNAME, checkFeedAuth } from "./feed-auth";

const PASSWORD = "unit-test-feed-password-0123456789";
const basic = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

describe("Google Ads lead feed sign-in", () => {
  beforeEach(() => {
    for (const k of Object.keys(mocks.env)) delete mocks.env[k];
  });

  it("is off (503) with no password set, even for a request that sends one", () => {
    expect(checkFeedAuth(basic(ADS_FEED_USERNAME, ""))).toEqual({
      ok: false,
      status: 503,
      error: "ads-feed-not-configured",
    });
    expect(checkFeedAuth(null)).toMatchObject({ ok: false, status: 503 });
  });

  it("is off (503) when the password set is shorter than 24 characters", () => {
    mocks.env.ADS_FEED_PASSWORD = "short-password";
    expect(
      checkFeedAuth(basic(ADS_FEED_USERNAME, "short-password")),
    ).toMatchObject({ ok: false, status: 503 });
  });

  it("opens for the fixed user name with the right password", () => {
    mocks.env.ADS_FEED_PASSWORD = PASSWORD;
    expect(checkFeedAuth(basic(ADS_FEED_USERNAME, PASSWORD))).toEqual({
      ok: true,
    });
  });

  it("keeps a colon inside the password", () => {
    mocks.env.ADS_FEED_PASSWORD = `${PASSWORD}:with:colons`;
    expect(
      checkFeedAuth(basic(ADS_FEED_USERNAME, `${PASSWORD}:with:colons`)),
    ).toEqual({ ok: true });
  });

  it("answers 401 for no header, another scheme, a wrong user and a wrong password", () => {
    mocks.env.ADS_FEED_PASSWORD = PASSWORD;
    const denied = { ok: false, status: 401, error: "unauthorized" };
    expect(checkFeedAuth(null)).toEqual(denied);
    expect(checkFeedAuth(`Bearer ${PASSWORD}`)).toEqual(denied);
    expect(checkFeedAuth("Basic not-base64!")).toEqual(denied);
    expect(checkFeedAuth(basic("someone-else", PASSWORD))).toEqual(denied);
    expect(checkFeedAuth(basic(ADS_FEED_USERNAME, `${PASSWORD}x`))).toEqual(
      denied,
    );
    expect(checkFeedAuth(basic(ADS_FEED_USERNAME, ""))).toEqual(denied);
  });
});
