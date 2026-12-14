/**
 * The channel word on a lead pointer (OPS-661). One fixed word, derived on the server from what the
 * stored lead already holds, so the Leads board can count enquiries that came from a Google Ads click.
 * The click id, the search term and the landing address never leave the site: only the word does.
 * Data minimisation, as in lead pointers (OPS-372).
 *
 * The site sends "Google Ads" or nothing. Organic, Direct and Other are on the board for later senders.
 */
export type LeadChannelWord = "Google Ads";

export type ChannelSource = {
  gclid?: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  landing_url?: string | null;
};

function nonEmpty(v: string | null | undefined): boolean {
  return typeof v === "string" && v.trim() !== "";
}

/** True when the landing address carries a non-empty gbraid or wbraid in its query. A bad address is false. */
function landingHasBraid(landingUrl: string | null | undefined): boolean {
  if (!nonEmpty(landingUrl)) return false;
  try {
    const q = new URL(landingUrl as string, "https://placeholder.invalid")
      .searchParams;
    return nonEmpty(q.get("gbraid")) || nonEmpty(q.get("wbraid"));
  } catch {
    return false;
  }
}

/** "Google Ads" when the lead came from a Google Ads click, otherwise null. Never throws. */
export function channelFor(lead: ChannelSource): LeadChannelWord | null {
  if (nonEmpty(lead.gclid)) return "Google Ads";
  if (landingHasBraid(lead.landing_url)) return "Google Ads";
  const source = (lead.utm_source ?? "").trim().toLowerCase();
  const medium = (lead.utm_medium ?? "").trim().toLowerCase();
  if (source === "google" && (medium === "cpc" || medium === "ppc"))
    return "Google Ads";
  return null;
}
