import "server-only";

import { safeEqual } from "@/lib/api/auth";
import { env } from "@/lib/env";

/**
 * Who may read the Google Ads lead feed.
 *
 * Google Ads fetches a file over HTTPS with a user name and a password (HTTP
 * Basic). The user name is fixed and not a secret. The password is the Worker
 * secret ADS_FEED_PASSWORD, set by the owner, who types the same value into
 * Google Ads. Until it is set the feed is off: 503, and no row is read.
 */
export const ADS_FEED_USERNAME = "google-ads";

/** A shorter password is refused outright, so a guessable one never opens the feed. */
export const ADS_FEED_MIN_PASSWORD_LENGTH = 24;

export type FeedAuth =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string };

export function checkFeedAuth(authorization: string | null): FeedAuth {
  const expected = env.ADS_FEED_PASSWORD ?? "";
  if (expected.length < ADS_FEED_MIN_PASSWORD_LENGTH) {
    return { ok: false, status: 503, error: "ads-feed-not-configured" };
  }
  const given = parseBasic(authorization);
  if (!given) return { ok: false, status: 401, error: "unauthorized" };
  // Both compares always run, so a wrong user name answers as slowly as a wrong password.
  const userOk = safeEqual(given.username, ADS_FEED_USERNAME);
  const passOk = safeEqual(given.password, expected);
  if (!userOk || !passOk) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

function parseBasic(
  header: string | null,
): { username: string; password: string } | null {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec((header ?? "").trim());
  if (!match) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  return {
    username: decoded.slice(0, colon),
    password: decoded.slice(colon + 1),
  };
}
