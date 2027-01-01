/**
 * Reply drafts (OPS-379, Leads desk Phase 2). After a stored, non-spam enquiry's pointer has reached
 * the Leads board, the site asks the Crew's shared AI Worker (crew-ai, entry point MmgLawDrafts) for
 * ONE draft reply and keeps it in the private R2 bucket the app already binds, as
 * lead-drafts/[leadId].json: { body, createdAt, usedAt, usedBy, outcome }. The admin shows it on the
 * lead's page with "Send draft", "Edit then send" and "Drop" (OPS-496: a draft is retired only when
 * a message is really sent or it is dropped, and the file records who and how).
 * NOTHING in this file ever sends a message to a visitor.
 *
 * Why R2 and not a table: the database is Supabase, failing part of the day (OPS-345) and on its
 * way to D1 (OPS-353); a new table needs a migration in both and no role applies one. The bucket
 * answers when the database does not, as for the held enquiries (OPS-398) and the lead events
 * (OPS-372).
 *
 * The site holds no AI key and no budget: both live in crew-ai, which answers { ok: false,
 * reason: "budget" } before any API call once the day's 50 cents is spent. Then no draft is made
 * and the lead is unchanged.
 *
 * Standards: human in the loop for AI-written client messages (the draft is stored, never sent),
 * data minimisation (no email address or phone number goes to the model), fail soft (no budget, no
 * binding, an error, a rule broken: no draft, nothing throws, only a reason word is logged).
 * Follows JetNine's src/lib/leads/drafts.ts (OPS-380).
 */
import { getCloudflareContext } from "@opennextjs/cloudflare";

import {
  NO_REPLY_NEEDED,
  MAX_DRAFT_CHARS,
  buildDraftFacts,
  draftInput,
  draftViolation,
  isStaffNote,
  saysNoReply,
  type DraftFacts,
} from "./draft-rules";
import { recordDraftEvent } from "./lead-events";
import {
  markDraftReadyWith,
  realDeps as realPointerDeps,
  type LeadsBinding,
} from "./pointer";

export const DRAFT_PREFIX = "lead-drafts/";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The model call and the read of its stream together. */
export const DRAFT_TIMEOUT_MS = 20_000;
const BUCKET_TIMEOUT_MS = 3_000;

export type DraftBucket = {
  put(
    key: string,
    value: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  /** R2 has it; optional so a fake bucket without it still fits. */
  delete?(key: string): Promise<unknown>;
};

export type DraftsBinding = {
  chat(
    input: unknown,
  ): Promise<
    | { ok: true; stream: ReadableStream<Uint8Array> }
    | { ok: false; reason: string }
  >;
};

export type DraftDeps = {
  binding: DraftsBinding | null;
  bucket: DraftBucket | null;
  /** The LEADS binding, to move the board row to Draft ready. */
  leads: { binding: LeadsBinding | null };
};

/** How a draft ended (OPS-496): sent as written, sent after an edit, or dropped. */
export type DraftOutcome = "sent" | "sent-edited" | "dropped";

export type StoredDraft = {
  body: string;
  createdAt: string;
  usedAt: string | null;
  /** The admin user who sent or dropped it (OPS-496). Null on drafts retired before that. */
  usedBy: string | null;
  /** How it ended (OPS-496). Null while open and on drafts retired before that. */
  outcome: DraftOutcome | null;
};

export type DraftResult =
  | { ok: true; chars: number }
  | { ok: false; reason: string };

export function draftKey(leadId: string): string {
  return `${DRAFT_PREFIX}${leadId}.json`;
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Why a stream gave no text (OPS-728): a closed list of words, so the site can say which of four
 * cases it was without logging anything the model wrote. "error line" is an error line from
 * crew-ai; "error [word]" is the same line when it carries a short lower-case field why (ready for
 * a later crew-ai change, nothing else is read from that line); "bad line" is a line that is not
 * JSON; "no end" is a stream that stopped before its end line; "empty" is an end line with no text.
 */
export type DraftStreamWhy =
  | "bad line"
  | "error line"
  | `error ${string}`
  | "no end"
  | "empty";

export type DraftStreamRead =
  | { ok: true; text: string }
  | { ok: false; why: DraftStreamWhy };

const ERROR_WHY = /^[a-z0-9 ]{1,24}$/;

/**
 * The text lines of crew-ai's stream, joined, or the one reason there is none. Since OPS-490 the
 * stream starts with a meta line ({"t":"meta","v":{"knowledge":...}}): it is skipped, only text
 * lines are kept.
 */
export async function readDraftStreamDetail(
  stream: ReadableStream<Uint8Array>,
): Promise<DraftStreamRead> {
  const text = await new Response(stream).text();
  let out = "";
  let ended = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let o: { t?: string; v?: unknown; why?: unknown };
    try {
      o = JSON.parse(line) as { t?: string; v?: unknown; why?: unknown };
    } catch {
      return { ok: false, why: "bad line" };
    }
    if (o && o.t === "error") {
      return {
        ok: false,
        why:
          typeof o.why === "string" && ERROR_WHY.test(o.why)
            ? `error ${o.why}`
            : "error line",
      };
    }
    if (o && o.t === "text" && typeof o.v === "string") out += o.v;
    if (o && o.t === "end") ended = true;
  }
  if (!ended) return { ok: false, why: "no end" };
  const body = out.trim();
  if (body.length < 1) return { ok: false, why: "empty" };
  return { ok: true, text: body };
}

/**
 * The text lines of crew-ai's stream, joined. Null when the answer holds an error line, stopped
 * before its end line, or is empty. (The reason is readDraftStreamDetail's.)
 */
export async function readDraftStream(
  stream: ReadableStream<Uint8Array>,
): Promise<string | null> {
  const read = await readDraftStreamDetail(stream);
  return read.ok ? read.text : null;
}

/** Writes one open draft for a lead (also used by the staging selftest of OPS-496). */
export async function storeDraftWith(
  bucket: DraftBucket,
  leadId: string,
  body: string,
  now: Date = new Date(),
): Promise<void> {
  const stored: StoredDraft = {
    body,
    createdAt: now.toISOString(),
    usedAt: null,
    usedBy: null,
    outcome: null,
  };
  await within(
    Promise.resolve(
      bucket.put(draftKey(leadId), JSON.stringify(stored), {
        httpMetadata: { contentType: "application/json" },
      }),
    ),
    BUCKET_TIMEOUT_MS,
  );
}

function fail(reason: string): DraftResult {
  console.warn(`[drafts] no draft: ${reason}`);
  return { ok: false, reason };
}

/**
 * Asks for one draft, stores it and tells the board. Never throws. On budget, invalid, upstream or
 * timeout, an error line, a rule broken, a missing binding or bucket: stores nothing, calls no
 * updateLead and logs only the reason word.
 */
export async function draftWith(
  deps: DraftDeps,
  subject: { leadId: string; facts: string },
  now: Date = new Date(),
): Promise<DraftResult> {
  try {
    if (!ID.test(subject.leadId)) return fail("bad id");
    if (!deps.binding) return fail("no binding");
    if (!deps.bucket) return fail("no bucket");
    const bucket = deps.bucket;

    const binding = deps.binding;
    const answer = await within<{ text: string } | { reason: string }>(
      (async () => {
        const res = await binding.chat(draftInput(subject.facts));
        if (!res.ok) return { reason: String(res.reason).slice(0, 20) };
        const read = await readDraftStreamDetail(res.stream);
        // OPS-728: one word says which of the cases it was (the log said "no text" for all).
        return read.ok
          ? { text: read.text }
          : { reason: `no text: ${read.why}` };
      })(),
      DRAFT_TIMEOUT_MS,
    );
    if ("reason" in answer) return fail(answer.reason);

    const text = answer.text.slice(0, MAX_DRAFT_CHARS);
    if (saysNoReply(text)) return fail(NO_REPLY_NEEDED);
    const broken = draftViolation(text, subject.facts);
    if (broken) return fail(`rule: ${broken}`);

    await storeDraftWith(bucket, subject.leadId, text, now);
    await markDraftReadyWith(deps.leads, subject.leadId);
    return { ok: true, chars: text.length };
  } catch (err) {
    // OPS-728: within() rejects with Error("timeout"); name it, else it reads "Error".
    if (err instanceof Error && err.message === "timeout")
      return fail("timeout");
    return fail(err instanceof Error ? err.name : "error");
  }
}

/**
 * Records how a draft ended as a small marker (OPS-728): draft-ok, or draft-failed with the reason
 * word, so /api/health can count them and say why the newest failed. The marker holds an id, a time
 * and the word only. Never throws.
 */
export async function recordDraftOutcome(
  leadId: string,
  result: DraftResult,
): Promise<void> {
  try {
    await recordDraftEvent(leadId, result.ok ? null : result.reason);
  } catch {
    // recordLeadEvent never throws; this keeps the promise if it ever does
  }
}

/** The stored draft of a lead, used or not; null when there is none or it cannot be read. */
export async function readStoredDraftWith(
  bucket: DraftBucket | null,
  leadId: string,
): Promise<StoredDraft | null> {
  try {
    if (!bucket || !ID.test(leadId)) return null;
    const obj = await within(
      Promise.resolve(bucket.get(draftKey(leadId))),
      BUCKET_TIMEOUT_MS,
    );
    if (!obj) return null;
    const parsed = JSON.parse(await obj.text()) as Partial<StoredDraft>;
    if (typeof parsed.body !== "string" || typeof parsed.createdAt !== "string")
      return null;
    const outcome = parsed.outcome;
    return {
      body: parsed.body,
      createdAt: parsed.createdAt,
      usedAt: typeof parsed.usedAt === "string" ? parsed.usedAt : null,
      // Drafts stored before OPS-496 carry neither field: they read as null.
      usedBy: typeof parsed.usedBy === "string" ? parsed.usedBy : null,
      outcome:
        outcome === "sent" || outcome === "sent-edited" || outcome === "dropped"
          ? outcome
          : null,
    };
  } catch {
    return null;
  }
}

/**
 * The lead's unused draft, or null (used, dismissed, none, unreadable). A note to the staff that an
 * older version kept as a draft counts as none, so it can never be shown or sent as the reply.
 */
export async function openDraftWith(
  bucket: DraftBucket | null,
  leadId: string,
): Promise<StoredDraft | null> {
  const d = await readStoredDraftWith(bucket, leadId);
  return d && d.usedAt === null && !isStaffNote(d.body) ? d : null;
}

/**
 * Retires a draft once, recording who ended it and how (OPS-496). True when this call changed it,
 * false when it was already used, missing or the write failed.
 */
export async function retireDraftWith(
  bucket: DraftBucket | null,
  leadId: string,
  ended: { by: string; outcome: DraftOutcome },
  at: Date = new Date(),
): Promise<boolean> {
  try {
    const d = await readStoredDraftWith(bucket, leadId);
    if (!bucket || !d || d.usedAt !== null) return false;
    const next: StoredDraft = {
      ...d,
      usedAt: at.toISOString(),
      usedBy: ended.by,
      outcome: ended.outcome,
    };
    await within(
      Promise.resolve(
        bucket.put(draftKey(leadId), JSON.stringify(next), {
          httpMetadata: { contentType: "application/json" },
        }),
      ),
      BUCKET_TIMEOUT_MS,
    );
    return true;
  } catch {
    return false;
  }
}

// ── Real dependencies, read per request ─────────────────────────────────────

type CfEnv = {
  CREW_AI_DRAFTS?: DraftsBinding;
  NEXT_INC_CACHE_R2_BUCKET?: DraftBucket;
};

async function cfEnv(): Promise<CfEnv | null> {
  try {
    const { env } = await getCloudflareContext({ async: true });
    return env as unknown as CfEnv;
  } catch {
    return null; // not inside a Cloudflare request
  }
}

export async function realDraftBucket(): Promise<DraftBucket | null> {
  return (await cfEnv())?.NEXT_INC_CACHE_R2_BUCKET ?? null;
}

export async function realDraftDeps(): Promise<DraftDeps> {
  const env = await cfEnv();
  return {
    binding: env?.CREW_AI_DRAFTS ?? null,
    bucket: env?.NEXT_INC_CACHE_R2_BUCKET ?? null,
    leads: { binding: realPointerDeps().binding },
  };
}

/**
 * Drafts a first reply for a stored, non-spam enquiry from the values the route already holds (no
 * second database read, so a draft does not depend on the database that fails part of the day).
 * Skips a lead that already has a draft, so a retry never writes a second one. Never throws.
 */
export async function draftForLead(
  leadId: string,
  fields: DraftFacts,
): Promise<DraftResult> {
  try {
    const deps = await realDraftDeps();
    if (await readStoredDraftWith(deps.bucket, leadId)) {
      return { ok: false, reason: "already drafted" };
    }
    const result = await draftWith(deps, {
      leadId,
      facts: buildDraftFacts(fields),
    });
    await recordDraftOutcome(leadId, result);
    return result;
  } catch (err) {
    const failed = fail(err instanceof Error ? err.name : "error");
    await recordDraftOutcome(leadId, failed);
    return failed;
  }
}

export async function readOpenDraft(
  leadId: string,
): Promise<StoredDraft | null> {
  return openDraftWith(await realDraftBucket(), leadId);
}

/** Deletes a lead's stored draft (audit MMG-M19). True when the delete ran. Never throws. */
export async function deleteDraftWith(
  bucket: DraftBucket | null,
  leadId: string,
): Promise<boolean> {
  try {
    if (!bucket?.delete || !ID.test(leadId)) return false;
    await within(
      Promise.resolve(bucket.delete(draftKey(leadId))),
      BUCKET_TIMEOUT_MS,
    );
    return true;
  } catch {
    return false;
  }
}

/** True once no draft is left: deleted, or no bucket here, so none was ever stored. */
export async function deleteStoredDraft(leadId: string): Promise<boolean> {
  const bucket = await realDraftBucket();
  if (!bucket) return true;
  return deleteDraftWith(bucket, leadId);
}
