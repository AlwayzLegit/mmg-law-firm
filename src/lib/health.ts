import { env } from "@/lib/env";
import { envName } from "@/lib/cloudflare/error-count";
import { dataProvider, type DataProvider } from "@/lib/db/provider";
import { countLeadEvents24h, readLastStoredAt } from "@/lib/leads/lead-events";
import { getStaticSupabase, isSupabaseConfigured } from "@/lib/supabase/server";

/**
 * Health answer for GET /api/health (OPS-27).
 *
 * Why it exists: public pages are served from stored copies by the front
 * Worker, so they keep loading when the database is down, while every
 * enquiry sent through the lead form (/api/leads) is lost. This says whether
 * the database answers right now.
 *
 * Least privilege: the public-key client reads one published practice area id,
 * which the public can already read (RLS policy practice_areas_public_read).
 * Never the service role. Fail closed: no configuration, an error, a timeout
 * or no row all mean unhealthy.
 *
 * Server errors (OPS-21): the body also holds errors24h and errors3h, the
 * number of 5xx answers the site gave in about the last 24 and 3 hours (the
 * Worker entry counts them, supabase/migrations/0040_error_counts.sql). Counts
 * only, by the owner's decision of 2026-11-14 ("the count is public too"). They
 * are read through error_counts_recent, which the anon key may call and which
 * returns nothing but those two numbers. null means not counted: migration 0040
 * is not applied yet, or the read failed. The counts never change ok, status,
 * failing or the 503: a 503 keeps meaning that the database does not answer.
 *
 * Lead storage (OPS-372): the body also holds a leads block with the time of the
 * newest stored lead and two counts of the last 24 hours, enquiries or texts the
 * database refused (failedStores24h) and pointers to the Leads board that were
 * refused or not sent (failedPointers24h). The two counts are R2 markers
 * (src/lib/leads/lead-events.ts), so they are still counted while the database is
 * down; null means not counted (no bucket, an error or no answer in 3 seconds).
 * lastStoredAt is the time the site last stored a (non-spam) enquiry, a marker in
 * the same bucket (the leads table is admin-only and this route never uses the
 * service role). Counts and one time only. They never change ok, status,
 * failing or the 503, which keep meaning that the database does not answer.
 *
 * What it never returns: error text, row data, keys, project names, a path.
 * The body holds exactly the keys of PublicHealth (db since OPS-467).
 */
export const DATABASE_TIMEOUT_MS = 5_000;

export interface PublicHealth {
  ok: boolean;
  status: "healthy" | "unhealthy";
  env: string;
  failing: string[];
  timestamp: string;
  /**
   * Which database this Worker reads: "d1" or "supabase" (OPS-467). One word, no
   * data; the only way to tell from outside which database an environment uses.
   */
  db: DataProvider;
  /** Server errors (5xx) in about the last 24 hours; null when not counted. */
  errors24h: number | null;
  /** Server errors (5xx) in about the last 3 hours; null when not counted. */
  errors3h: number | null;
  /** Lead storage, counts and one time only (OPS-372). */
  leads: LeadHealth;
}

export interface LeadHealth {
  /** Time the site last stored a (non-spam) enquiry; null when not read. */
  lastStoredAt: string | null;
  /** Enquiries or texts the database refused in the last 24 hours; null when not counted. */
  failedStores24h: number | null;
  /** Pointers to the Leads board that were refused or not sent in the last 24 hours; null when not counted. */
  failedPointers24h: number | null;
}

export interface ErrorCounts {
  errors24h: number | null;
  errors3h: number | null;
}

const NOT_COUNTED: ErrorCounts = { errors24h: null, errors3h: null };

const isCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * The two server-error counts of this environment. Any error, a missing
 * function (migration 0040 not applied), a timeout or an answer that is not two
 * whole numbers gives null for both. Only the error code is logged.
 */
export async function readErrorCounts(
  timeoutMs = DATABASE_TIMEOUT_MS,
): Promise<ErrorCounts> {
  if (!isSupabaseConfigured()) return NOT_COUNTED;
  try {
    const { data, error } = await getStaticSupabase()
      .rpc("error_counts_recent", { p_env: envName(env.NEXT_PUBLIC_SITE_URL) })
      .abortSignal(AbortSignal.timeout(timeoutMs));
    if (error) {
      console.error("health: error counts not read", error.code ?? "unknown");
      return NOT_COUNTED;
    }
    const row: unknown = Array.isArray(data) ? data[0] : data;
    const r = (row ?? {}) as Record<string, unknown>;
    if (isCount(r.errors24h) && isCount(r.errors3h)) {
      return { errors24h: r.errors24h, errors3h: r.errors3h };
    }
    return NOT_COUNTED;
  } catch {
    console.error("health: error counts threw");
    return NOT_COUNTED;
  }
}

/** True only when one published row came back without an error. */
export async function checkDatabase(
  timeoutMs = DATABASE_TIMEOUT_MS,
): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  try {
    const { data, error } = await getStaticSupabase()
      .from("practice_areas")
      .select("id")
      .eq("is_published", true)
      .limit(1)
      .abortSignal(AbortSignal.timeout(timeoutMs));
    if (error) {
      // The error code only: no message (it can quote the request) and no personal data.
      console.error("health: database check failed", error.code ?? "unknown");
      return false;
    }
    return Array.isArray(data) && data.length === 1;
  } catch {
    console.error("health: database check threw");
    return false;
  }
}

export async function readLeadHealth(): Promise<LeadHealth> {
  const [lastStoredAt, failedStores24h, failedPointers24h] = await Promise.all([
    readLastStoredAt(),
    countLeadEvents24h("not-stored"),
    countLeadEvents24h("pointer-failed"),
  ]);
  return { lastStoredAt, failedStores24h, failedPointers24h };
}

export async function publicHealth(
  now: Date = new Date(),
): Promise<PublicHealth> {
  const failing: string[] = [];
  const [databaseOk, counts] = await Promise.all([
    checkDatabase(),
    readErrorCounts(),
  ]);
  const leads = await readLeadHealth();
  if (!databaseOk) failing.push("database");
  const ok = failing.length === 0;
  return {
    ok,
    status: ok ? "healthy" : "unhealthy",
    env: env.NODE_ENV,
    db: dataProvider(),
    failing,
    timestamp: now.toISOString(),
    errors24h: counts.errors24h,
    errors3h: counts.errors3h,
    leads,
  };
}
