/**
 * The admin-managed redirects the proxy applies (table `redirects`).
 *
 * Audit MMG-M4: the proxy read them with a raw fetch to Supabase REST, whatever
 * DATA_PROVIDER said. In D1 mode that still called Supabase, and once the
 * Supabase variables are gone the read failed without a word and every redirect
 * an admin had created stopped working. Now:
 *
 *   DATA_PROVIDER=d1   the rows come from the provider-aware anon client
 *                      (getStaticSupabase(), which reads D1 under the same
 *                      public-read policy), loaded only in that mode so the
 *                      proxy's Supabase path is unchanged.
 *   otherwise          the same Supabase REST call as before.
 *
 * A failed read is no longer silent and no longer forgets: the last rules that
 * were read stay in force, and one warning line says the read failed (no row,
 * no address, no key in it).
 */
export type RedirectRule = { destination: string; permanent: boolean };

export type RedirectRow = {
  source_path: string;
  destination: string;
  permanent: boolean;
};

/** Reads every row, or throws. Null means "no store configured": no rules, no warning. */
export type RedirectReader = () => Promise<RedirectRow[] | null>;

const SELECT = "source_path,destination,permanent";

export function supabaseRestReader(
  url: string | undefined,
  anonKey: string | undefined,
  doFetch: typeof fetch = fetch,
): RedirectReader {
  return async () => {
    if (!url || !anonKey) return null;
    const res = await doFetch(`${url}/rest/v1/redirects?select=${SELECT}`, {
      headers: { apikey: anonKey, authorization: `Bearer ${anonKey}` },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as RedirectRow[];
  };
}

/** D1 mode: the anon client of the data provider. Imported on first use only. */
export function providerReader(): RedirectReader {
  return async () => {
    const { getStaticSupabase } = await import("@/lib/supabase/server");
    const { data, error } = await getStaticSupabase()
      .from("redirects")
      .select(SELECT);
    if (error) throw new Error("query failed");
    return (data ?? []) as RedirectRow[];
  };
}

export function toRuleMap(rows: RedirectRow[]): Map<string, RedirectRule> {
  const map = new Map<string, RedirectRule>();
  for (const r of rows) {
    if (typeof r?.source_path !== "string" || typeof r?.destination !== "string") continue;
    map.set(r.source_path, {
      destination: r.destination,
      permanent: Boolean(r.permanent),
    });
  }
  return map;
}

export const REDIRECT_TTL_MS = 60_000;

/**
 * A per-instance cache: the store is read at most once per TTL window, never
 * on every request. `reader` is called for each refresh so the choice follows
 * DATA_PROVIDER, which Workers attach per request.
 */
export function makeRedirectCache(options: {
  reader: () => RedirectReader;
  ttlMs?: number;
  now?: () => number;
  warn?: (line: string) => void;
}): () => Promise<Map<string, RedirectRule>> {
  const ttl = options.ttlMs ?? REDIRECT_TTL_MS;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((line: string) => console.warn(line));
  let cached: { map: Map<string, RedirectRule>; expires: number } | null = null;

  return async () => {
    if (cached && cached.expires > now()) return cached.map;
    let map = cached?.map ?? new Map<string, RedirectRule>();
    try {
      const rows = await options.reader()();
      map = rows ? toRuleMap(rows) : new Map<string, RedirectRule>();
    } catch (err) {
      // Redirects are best effort: never block a request on this lookup. Keep
      // the last rules that were read and say so, once per window.
      const what = err instanceof Error ? err.message.slice(0, 80) : "unknown error";
      warn(
        `[redirects] read failed (${what}); keeping ${map.size} rule(s) from the last good read`,
      );
    }
    cached = { map, expires: now() + ttl };
    return map;
  };
}
