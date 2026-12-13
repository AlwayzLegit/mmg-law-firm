/**
 * Intake prep, the store (OPS-497). Asks crew-ai for ONE staff note on a new enquiry and keeps it
 * in the private R2 bucket the app already binds, as lead-prep/[leadId].json:
 * { likelyArea, dates, createdAt }. The admin shows it on the lead's page. NOTHING here sends
 * anything to a visitor, and nothing in the note reaches the person.
 *
 * Why R2 and not a table: Postgres migrations are frozen until the cutover and the bucket answers
 * when the database does not, as for the reply drafts (src/lib/leads/drafts.ts) and the lead events.
 *
 * The site holds no AI key and no budget: both live in crew-ai, which answers { ok: false, reason }
 * before any API call once the day's 50 cents is spent. Then no note is made and the lead is
 * unchanged. The flag LEAD_INTAKE_PREP ships on in staging only; production makes no call until the
 * owner turns it on.
 *
 * Standards: human in the loop, grounded extraction, data minimisation, fail soft (no budget, no
 * binding, an error, a bad stream: no note, nothing throws, only a reason word is logged).
 */
import { getCloudflareContext } from "@opennextjs/cloudflare";

import { realDraftDeps, type DraftBucket, type DraftsBinding } from "./drafts";
import {
  PREP_TOOL_NAME,
  checkPrep,
  prepFacts,
  prepInput,
  type CheckedPrep,
  type PrepFacts,
  type PrepInput,
} from "./intake-prep";

export const PREP_PREFIX = "lead-prep/";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The model call and the read of its stream together. */
export const PREP_TIMEOUT_MS = 20_000;
const BUCKET_TIMEOUT_MS = 3_000;

export type PrepDeps = {
  binding: DraftsBinding | null;
  bucket: DraftBucket | null;
};

export type StoredPrep = CheckedPrep & { createdAt: string };

export type PrepResult =
  | { ok: true; prep: StoredPrep }
  | { ok: false; reason: string };

export function prepKey(leadId: string): string {
  return `${PREP_PREFIX}${leadId}.json`;
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The tool call in crew-ai's stream: the input of the last { t: "tool", name: "intake_prep" }
 * line. Meta lines are skipped. Null when the stream holds an error line, stopped before its end
 * line, or holds no such tool call.
 */
export async function readPrepStream(
  stream: ReadableStream<Uint8Array>,
): Promise<unknown | null> {
  const text = await new Response(stream).text();
  let input: unknown = null;
  let found = false;
  let ended = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let o: { t?: string; name?: string; input?: unknown };
    try {
      o = JSON.parse(line) as { t?: string; name?: string; input?: unknown };
    } catch {
      return null;
    }
    if (o.t === "error") return null;
    if (o.t === "tool" && o.name === PREP_TOOL_NAME) {
      input = o.input;
      found = true;
    }
    if (o.t === "end") ended = true;
  }
  return ended && found ? input : null;
}

function fail(reason: string): PrepResult {
  console.warn(`[intake-prep] no note: ${reason}`);
  return { ok: false, reason };
}

/**
 * Asks for one note, checks it and stores it. Never throws. On budget, invalid, upstream or
 * timeout, an error line, a missing tool call, a missing binding or bucket: stores nothing and
 * logs only the reason word. A model answer with no usable part is still stored (empty), so a
 * retry does not ask again and the staff card can say there was nothing in what they wrote.
 */
export async function prepWith(
  deps: PrepDeps,
  subject: { leadId: string; input: PrepInput },
  now: Date = new Date(),
): Promise<PrepResult> {
  try {
    if (!ID.test(subject.leadId)) return fail("bad id");
    if (!deps.binding) return fail("no binding");
    if (!deps.bucket) return fail("no bucket");
    const bucket = deps.bucket;
    const binding = deps.binding;
    const facts: PrepFacts = prepFacts(subject.input);

    const answer = await within<{ tool: unknown } | { reason: string }>(
      (async () => {
        const res = await binding.chat(prepInput(facts));
        if (!res.ok) return { reason: String(res.reason).slice(0, 20) };
        const read = await readPrepStream(res.stream);
        return read === null ? { reason: "no tool call" } : { tool: read };
      })(),
      PREP_TIMEOUT_MS,
    );
    if ("reason" in answer) return fail(answer.reason);

    const prep: StoredPrep = {
      ...checkPrep(answer.tool, facts),
      createdAt: now.toISOString(),
    };
    await within(
      Promise.resolve(
        bucket.put(prepKey(subject.leadId), JSON.stringify(prep), {
          httpMetadata: { contentType: "application/json" },
        }),
      ),
      BUCKET_TIMEOUT_MS,
    );
    return { ok: true, prep };
  } catch (err) {
    return fail(err instanceof Error ? err.name : "error");
  }
}

/** The stored note of a lead; null when there is none or it cannot be read. */
export async function readPrepWith(
  bucket: DraftBucket | null,
  leadId: string,
): Promise<StoredPrep | null> {
  try {
    if (!bucket || !ID.test(leadId)) return null;
    const obj = await within(
      Promise.resolve(bucket.get(prepKey(leadId))),
      BUCKET_TIMEOUT_MS,
    );
    if (!obj) return null;
    const parsed = JSON.parse(await obj.text()) as Partial<StoredPrep>;
    if (typeof parsed.createdAt !== "string") return null;
    const dates = Array.isArray(parsed.dates)
      ? parsed.dates.filter(
          (d): d is StoredPrep["dates"][number] =>
            Boolean(d) &&
            typeof d.quote === "string" &&
            typeof d.kind === "string",
        )
      : [];
    return {
      likelyArea:
        typeof parsed.likelyArea === "string" ? parsed.likelyArea : null,
      dates,
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

/** Deletes a lead's stored note (privacy, audit MMG-M19). True when the delete ran. Never throws. */
export async function deletePrepWith(
  bucket: DraftBucket | null,
  leadId: string,
): Promise<boolean> {
  try {
    if (!bucket?.delete || !ID.test(leadId)) return false;
    await within(
      Promise.resolve(bucket.delete(prepKey(leadId))),
      BUCKET_TIMEOUT_MS,
    );
    return true;
  } catch {
    return false;
  }
}

// ── Real dependencies, read per request ─────────────────────────────────────

async function realBucket(): Promise<DraftBucket | null> {
  return (await realDraftDeps()).bucket;
}

/** The flag LEAD_INTAKE_PREP: "1" only in the staging vars of wrangler.jsonc until the owner says. */
export async function prepEnabled(): Promise<boolean> {
  let fromWorker: string | undefined;
  try {
    const { env } = await getCloudflareContext({ async: true });
    fromWorker = (env as unknown as { LEAD_INTAKE_PREP?: string })
      .LEAD_INTAKE_PREP;
  } catch {
    // not inside a Cloudflare request
  }
  return (fromWorker ?? process.env.LEAD_INTAKE_PREP) === "1";
}

/**
 * Makes the staff note for a stored, non-spam enquiry from the values the route already holds (no
 * second database read). Does nothing with the flag off. Skips a lead that already has a note, so a
 * retry never asks twice. Never throws.
 */
export async function prepForLead(
  leadId: string,
  fields: PrepInput,
): Promise<PrepResult> {
  try {
    if (!(await prepEnabled())) return { ok: false, reason: "off" };
    const { binding, bucket } = await realDraftDeps();
    if (await readPrepWith(bucket, leadId)) {
      return { ok: false, reason: "already prepared" };
    }
    return await prepWith({ binding, bucket }, { leadId, input: fields });
  } catch (err) {
    return fail(err instanceof Error ? err.name : "error");
  }
}

export async function readPrep(leadId: string): Promise<StoredPrep | null> {
  return readPrepWith(await realBucket(), leadId);
}

/** True once no note is left: deleted, or no bucket here, so none was ever stored. */
export async function deleteStoredPrep(leadId: string): Promise<boolean> {
  const bucket = await realBucket();
  if (!bucket) return true;
  return deletePrepWith(bucket, leadId);
}
