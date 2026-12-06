import { dataProvider } from "@/lib/db/provider";
import { env } from "@/lib/env";
import { isSupabaseConfigured } from "@/lib/supabase/server";

/**
 * Is there a data store to read from and write to (MMG-9)?
 *
 *   DATA_PROVIDER=d1   yes. The store is the Worker's D1 binding, and it needs
 *       no Supabase variable. A missing binding fails each query loudly
 *       (src/lib/db/provider.ts), which is the wanted outcome: an error, never
 *       seed content or a discarded enquiry.
 *   otherwise          yes when the Supabase URL and anon key are set.
 *
 * Use this for every "can I query" test. isSupabaseConfigured() stays the test
 * for Supabase sign-in only: after the move to D1 the Supabase variables are
 * removed, and a test on them would send the lead route, the rate limiter and
 * every content read down their "nothing configured" branch.
 */
export function isDataConfigured(): boolean {
  return dataProvider() === "d1" || isSupabaseConfigured();
}

/**
 * The same question for the service client (getServiceSupabase()): in Supabase
 * mode it also needs the service role key; in D1 mode the binding is enough.
 */
export function isServiceDataConfigured(): boolean {
  if (dataProvider() === "d1") return true;
  return isSupabaseConfigured() && Boolean(env.SUPABASE_SERVICE_ROLE_KEY);
}
