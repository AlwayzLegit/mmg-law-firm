import { createHash } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  HOLD_PREFIX,
  isUnverifiedHold,
  type HeldLead,
} from "@/lib/cloudflare/lead-hold";
import { consentTextFor } from "@/lib/i18n";
import { LOCALE_LEAD_TAG } from "@/lib/i18n/config";
import { detectSpam, parseClientIp } from "@/lib/leads/intake";
import { LeadSchema, type LeadInput } from "@/lib/validation/lead";

/**
 * Replay of held enquiries (OPS-399). While the database is down the front
 * Worker keeps each enquiry as an R2 object under `held-leads/` (OPS-398,
 * src/lib/cloudflare/lead-hold.ts) and deletes it after 7 days. This puts them
 * into `leads` once a database answers.
 *
 * Standard: store-and-forward with idempotent replay (the consumer side of the
 * transactional outbox). Delivery is at least once; the duplicate check before
 * each insert makes a second pass over the same object insert nothing; the
 * object is deleted only after its insert returned an id. Two calls at the same
 * time (a cron round and a manual one) cannot both insert one object: each
 * object is claimed first through a row in `api_idempotency` whose primary key
 * (principal, idem_key) lets exactly one writer in.
 *
 * Data minimisation (GDPR Art. 5(1)(c) as the house standard): this module logs
 * nothing. The caller logs one fixed line of counts. Never a lead field, the IP
 * or an object key.
 */

/** The slice of an R2 bucket the replay uses (structural: no Workers types in src/). */
export type ReplayBucket = {
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  delete(key: string): Promise<unknown>;
};

export type ReplayDb = Pick<SupabaseClient, "from">;

/** `live` inserts and deletes; `dry` and `selftest` read and check only. */
export type ReplayMode = "live" | "dry" | "selftest";

export const SELFTEST_PREFIX = `${HOLD_PREFIX}selftest/`;
/** Objects the selftest mode reads. */
export const SELFTEST_REPLAY_PREFIX = `${SELFTEST_PREFIX}replay/`;
/** At most this many records per call; the cron comes back every 15 minutes. */
export const MAX_RECORDS_PER_CALL = 25;
/** The route's limit of 5 an hour per address, applied inside the batch. */
const RATE_LIMIT_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
/** An app insert that landed late still carries its own consent_ts a little after receivedAt. */
const DUPLICATE_BEFORE_MS = 60 * 1000;
const DUPLICATE_AFTER_MS = 5 * 60 * 1000;
/** The claim row per object: `api_idempotency` (principal, idem_key) is its primary key. */
const CLAIM_PRINCIPAL = "replay-held";
/** A claim a crashed round left behind frees itself after this (the cron comes every 15 minutes). */
const CLAIM_LEASE_MS = 10 * 60 * 1000;
/** The owner-approved test enquiry (OPS-399): deleted, never inserted. */
const TEST_NAME_PREFIX = "TEST Crew";

export type ReplayCounts = {
  listed: number;
  /** Passed the schema and is not a test enquiry (duplicates and spam are inside). */
  valid: number;
  inserted: number;
  duplicate: number;
  invalid: number;
  test: number;
  spam: number;
  /** Objects left in the bucket after this call. */
  kept: number;
  /** dry and selftest only: valid, not duplicate. */
  wouldInsert: number;
};

export type InsertedLead = {
  id: string;
  data: LeadInput;
  receivedAt: string;
  reason: HeldLead["reason"];
  isSpam: boolean;
  ip: string | null;
};

export type ReplayResult = {
  ok: boolean;
  error?: "db-insert-failed";
  counts: ReplayCounts;
  inserted: InsertedLead[];
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

type Parsed = {
  key: string;
  record: HeldLead;
  receivedMs: number;
};

type Candidate = { key: string; parsed: Parsed | null };

function parseRecord(key: string, text: string): Parsed | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw) || raw.v !== 1) return null;
  if (typeof raw.receivedAt !== "string") return null;
  const receivedMs = Date.parse(raw.receivedAt);
  if (Number.isNaN(receivedMs)) return null;
  if (!isPlainObject(raw.lead)) return null;
  // MMG-10: the three unverified reasons are kept as they are; anything else
  // reads as the app's own "checked, not stored" answer, as before.
  const why: unknown = raw.reason;
  const reason: HeldLead["reason"] =
    why === "app-timeout" || why === "app-error" || why === "app-unreachable"
      ? why
      : "db-insert-failed";
  const consent = isPlainObject(raw.consent) ? raw.consent : {};
  const record: HeldLead = {
    v: 1,
    receivedAt: new Date(receivedMs).toISOString(),
    reason,
    lead: raw.lead,
    consent: {
      ip: typeof consent.ip === "string" ? consent.ip : null,
      userAgent:
        typeof consent.userAgent === "string" ? consent.userAgent : null,
    },
  };
  return { key, record, receivedMs };
}

type ClaimResult = "claimed" | "busy" | "error";

/**
 * Take the claim on one object: an insert into `api_idempotency` keyed by the
 * hash of the object key (never the key itself). The primary key lets one
 * writer in; a second gets 23505 and leaves the object to the first. A claim
 * past its lease belonged to a round that died, and is replaced once.
 */
async function claimRecord(db: ReplayDb, key: string): Promise<ClaimResult> {
  const idemKey = createHash("sha256").update(key).digest("hex");
  const tryInsert = () =>
    db.from("api_idempotency").insert({
      principal: CLAIM_PRINCIPAL,
      idem_key: idemKey,
      request_hash: idemKey,
      state: "in_progress",
      expires_at: new Date(Date.now() + CLAIM_LEASE_MS).toISOString(),
    });
  const first = await tryInsert();
  if (!first.error) return "claimed";
  if (first.error.code !== "23505") return "error";
  const stale = await db
    .from("api_idempotency")
    .delete()
    .eq("principal", CLAIM_PRINCIPAL)
    .eq("idem_key", idemKey)
    .lt("expires_at", new Date().toISOString())
    .select("idem_key");
  if (stale.error || (stale.data ?? []).length === 0) {
    return stale.error ? "error" : "busy";
  }
  const second = await tryInsert();
  if (!second.error) return "claimed";
  return second.error.code === "23505" ? "busy" : "error";
}

/** Let go of a claim. A failure here only means the lease runs out by itself. */
async function releaseClaim(db: ReplayDb, key: string): Promise<void> {
  try {
    await db
      .from("api_idempotency")
      .delete()
      .eq("principal", CLAIM_PRINCIPAL)
      .eq("idem_key", createHash("sha256").update(key).digest("hex"));
  } catch {
    // The lease ends the claim.
  }
}

async function listKeys(
  bucket: ReplayBucket,
  prefix: string,
  skipSelftest: boolean,
): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, limit: 1000, cursor });
    for (const object of page.objects) {
      if (skipSelftest && object.key.startsWith(SELFTEST_PREFIX)) continue;
      keys.push(object.key);
      if (keys.length >= MAX_RECORDS_PER_CALL) return keys;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/**
 * Replay up to 25 held records. `bucket` and `db` are passed in so the whole
 * thing is testable with fakes. An insert (or lookup) error stops the batch,
 * keeps the object and answers `{ ok: false, error: "db-insert-failed" }` with
 * the counts so far: the next round tries again, inside the 7 days.
 */
export async function replayHeld(opts: {
  bucket: ReplayBucket;
  db: ReplayDb;
  mode: ReplayMode;
}): Promise<ReplayResult> {
  const { bucket, db, mode } = opts;
  const live = mode === "live";
  const counts: ReplayCounts = {
    listed: 0,
    valid: 0,
    inserted: 0,
    duplicate: 0,
    invalid: 0,
    test: 0,
    spam: 0,
    kept: 0,
    wouldInsert: 0,
  };
  const inserted: InsertedLead[] = [];

  const keys =
    mode === "selftest"
      ? await listKeys(bucket, SELFTEST_REPLAY_PREFIX, false)
      : await listKeys(bucket, HOLD_PREFIX, true);

  // Read every object first, then work through them oldest first, so the
  // per-address count below sees earlier enquiries before later ones.
  const candidates: Candidate[] = [];
  for (const key of keys) {
    const object = await bucket.get(key);
    if (!object) continue; // already gone (a parallel round or the lifecycle rule)
    counts.listed++;
    candidates.push({ key, parsed: parseRecord(key, await object.text()) });
  }
  candidates.sort(
    (a, b) => (a.parsed?.receivedMs ?? 0) - (b.parsed?.receivedMs ?? 0),
  );

  const seenByIp = new Map<string, number[]>();

  let deleted = 0;
  // Objects still in the bucket when the call ends: everything not deleted.
  const finish = (
    result: Omit<ReplayResult, "counts" | "inserted">,
  ): ReplayResult => {
    counts.kept = counts.listed - deleted;
    return { ...result, counts, inserted };
  };

  const drop = async (key: string): Promise<void> => {
    if (!live) return;
    try {
      await bucket.delete(key);
      deleted++;
    } catch {
      // The lead is already dealt with; a second round finds the object again
      // and drops it (a duplicate, an invalid or a test record stays one).
    }
  };

  for (const { key, parsed } of candidates) {
    if (!parsed) {
      counts.invalid++;
      await drop(key);
      continue;
    }
    const { record, receivedMs } = parsed;

    const fullName = record.lead.full_name;
    if (typeof fullName === "string" && fullName.startsWith(TEST_NAME_PREFIX)) {
      counts.test++;
      await drop(key);
      continue;
    }

    // The schema as it is: Turnstile cannot be checked later (a token is single
    // use and lives 300 seconds), so a placeholder token passes the one check
    // that is about the token, and everything else is checked for real.
    const checked = LeadSchema.safeParse({
      ...record.lead,
      turnstileToken: "held-replay",
    });
    if (!checked.success) {
      counts.invalid++;
      await drop(key);
      continue;
    }
    counts.valid++;
    const data = checked.data;

    // The route's limit of 5 an hour per address, inside this batch.
    const ip = record.consent.ip;
    let rateSpam = false;
    if (ip) {
      const earlier = seenByIp.get(ip) ?? [];
      const inWindow = earlier.filter(
        (ms) => Math.abs(receivedMs - ms) <= HOUR_MS,
      ).length;
      rateSpam = inWindow >= RATE_LIMIT_PER_HOUR;
      earlier.push(receivedMs);
      seenByIp.set(ip, earlier);
    }
    const isSpam =
      detectSpam({
        fullName: data.full_name,
        description: data.description,
        honeypot: data.hp_q7,
        company: data.company,
        elapsedMs: data.elapsed_ms,
      }) || rateSpam;

    // Claim the object before anything is read or written for it. Dry and
    // selftest runs write nothing, so they take no claim.
    if (live) {
      const claim = await claimRecord(db, key);
      if (claim === "error")
        return finish({ ok: false, error: "db-insert-failed" });
      if (claim === "busy") continue; // another call has this object; it stays
    }
    try {
      // Idempotency: the same phone with a consent time from one minute before to
      // five minutes after receivedAt is this enquiry (or the app stored it late).
      const dup = await db
        .from("leads")
        .select("id")
        .eq("phone", data.phone)
        .gte(
          "consent_ts",
          new Date(receivedMs - DUPLICATE_BEFORE_MS).toISOString(),
        )
        .lte(
          "consent_ts",
          new Date(receivedMs + DUPLICATE_AFTER_MS).toISOString(),
        )
        .limit(1);
      if (dup.error) {
        return finish({ ok: false, error: "db-insert-failed" });
      }
      if ((dup.data ?? []).length > 0) {
        counts.duplicate++;
        await drop(key);
        continue;
      }

      if (!live) {
        counts.wouldInsert++;
        continue;
      }

      // The same slug lookups as /api/leads. A lookup error means the database is
      // not answering properly: stop and keep the object rather than store the
      // lead without its matter and place.
      let practiceAreaId: string | null = null;
      let countyId: string | null = null;
      let cityId: string | null = null;
      if (data.practice_area) {
        const r = await db
          .from("practice_areas")
          .select("id")
          .eq("slug", data.practice_area)
          .maybeSingle();
        if (r.error) {
          return finish({ ok: false, error: "db-insert-failed" });
        }
        practiceAreaId = r.data?.id ?? null;
      }
      if (data.county_slug) {
        const r = await db
          .from("counties")
          .select("id")
          .eq("slug", data.county_slug)
          .maybeSingle();
        if (r.error) {
          return finish({ ok: false, error: "db-insert-failed" });
        }
        countyId = r.data?.id ?? null;
      }
      if (data.city_slug && countyId) {
        const r = await db
          .from("cities")
          .select("id")
          .eq("slug", data.city_slug)
          .eq("county_id", countyId)
          .maybeSingle();
        if (r.error) {
          return finish({ ok: false, error: "db-insert-failed" });
        }
        cityId = r.data?.id ?? null;
      }

      const localeTag = data.locale ? LOCALE_LEAD_TAG[data.locale] : null;
      const tags = [
        ...(localeTag ? [localeTag] : []),
        "held-replay",
        ...(isUnverifiedHold(record.reason) ? ["captcha-unchecked"] : []),
      ];
      const insert = await db
        .from("leads")
        .insert({
          full_name: data.full_name,
          email: data.email ?? null,
          phone: data.phone,
          preferred_contact: data.preferred_contact ?? "phone",
          practice_area_id: practiceAreaId,
          county_id: countyId,
          city_id: cityId,
          incident_date: data.incident_date ?? null,
          description: data.description ?? null,
          has_attorney: data.has_attorney ?? false,
          // What the person ticked, never a fixed true (OPS-410 makes the box optional).
          consent_contact:
            (record.lead as { consent_contact?: unknown }).consent_contact ===
            true,
          consent_text: consentTextFor(data.locale),
          tags,
          consent_ip: parseClientIp(ip, null),
          consent_ts: record.receivedAt,
          source_url: data.source_url ?? null,
          landing_url: data.landing_url ?? null,
          utm_source: data.utm_source ?? null,
          utm_medium: data.utm_medium ?? null,
          utm_campaign: data.utm_campaign ?? null,
          utm_term: data.utm_term ?? null,
          utm_content: data.utm_content ?? null,
          gclid: data.gclid ?? null,
          referrer: data.referrer ?? null,
          user_agent: record.consent.userAgent,
          status: isSpam ? "spam" : "new",
        })
        .select("id")
        .maybeSingle();
      const id = insert.data?.id ?? null;
      if (insert.error || !id) {
        return finish({ ok: false, error: "db-insert-failed" });
      }

      counts.inserted++;
      if (isSpam) counts.spam++;
      inserted.push({
        id: String(id),
        data,
        receivedAt: record.receivedAt,
        reason: record.reason,
        isSpam,
        ip,
      });
      // Delete only after the insert returned an id.
      await drop(key);
    } finally {
      if (live) await releaseClaim(db, key);
    }
  }

  return finish({ ok: true });
}

/** The fixed log line for a replay round: counts only. */
export function replayLogLine(mode: ReplayMode, counts: ReplayCounts): string {
  return (
    `[replay-held] mode=${mode} listed=${counts.listed} inserted=${counts.inserted} ` +
    `duplicate=${counts.duplicate} invalid=${counts.invalid} test=${counts.test} ` +
    `spam=${counts.spam} kept=${counts.kept}`
  );
}
