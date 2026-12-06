/**
 * The one way this site reads a visitor's IP address (MMG-21). Used for the
 * rate limit keys (leads, login), the consent record of an enquiry
 * (leads.consent_ip, the held copy) and the audit log.
 *
 * Order, and why:
 *   1. cf-connecting-ip. Cloudflare sets it at the edge to the address that
 *      connected, and overwrites anything a client sent under that name.
 *   2. The LAST hop of x-forwarded-for. A proxy appends the address it saw to
 *      whatever list the client already sent, so the first hop is whatever the
 *      client typed, and only the last one was written by infrastructure. The
 *      first hop was used before: a script could rotate it to lift the rate
 *      limit, and a forged value was stored as the TCPA consent record.
 *   3. x-real-ip, for a host that sets only that.
 *
 * A value that does not look like an IPv4 or IPv6 address is skipped, so a
 * forged header cannot poison a rate limit key or a stored row.
 *
 * No import on purpose: the front Worker (cloudflare/front.ts, bundled by
 * wrangler) loads this file through a relative path.
 */

const IP_RE = /^[0-9a-fA-F:.]{3,45}$/;

function clean(raw: string | null | undefined): string | null {
  const candidate = (raw ?? "").trim().slice(0, 45);
  return candidate && IP_RE.test(candidate) ? candidate : null;
}

function lastHop(forwardedFor: string | null | undefined): string | null {
  if (!forwardedFor) return null;
  const hops = forwardedFor.split(",");
  return clean(hops[hops.length - 1]);
}

export type ClientIpHeaders = {
  cfConnectingIp?: string | null;
  forwardedFor?: string | null;
  realIp?: string | null;
};

/** The visitor's address from the three header values, or null when none is usable. */
export function clientIpFrom(parts: ClientIpHeaders): string | null {
  return (
    clean(parts.cfConnectingIp) ??
    lastHop(parts.forwardedFor) ??
    clean(parts.realIp)
  );
}

/** The same, read from a request's headers. */
export function clientIpFromHeaders(
  headers: Headers | null | undefined,
): string | null {
  if (!headers) return null;
  return clientIpFrom({
    cfConnectingIp: headers.get("cf-connecting-ip"),
    forwardedFor: headers.get("x-forwarded-for"),
    realIp: headers.get("x-real-ip"),
  });
}
