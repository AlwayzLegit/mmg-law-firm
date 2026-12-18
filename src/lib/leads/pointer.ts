/**
 * Lead pointers (OPS-372, Leads desk Phase 1). After an enquiry is stored, the site sends ONE
 * pointer to the Crew's Leads board through the LEADS service binding (crew-intake, entrypoint
 * MmgLawIntake). The pointer holds no name, phone, email or message text: a source word, a short
 * kind, the id of the stored row, a link to the admin page and two times. The site holds no key.
 * A refused or missing binding is counted (lead-events.ts) and never fails a submit.
 *
 * Standard: transactional outbox with at-least-once delivery. The row is stored first, the pointer
 * is sent after, and every failed send is counted so /api/health shows it. Data minimisation: the
 * receiver (intake/src/validate.ts validateLead, AlwayzLegit-Crew at 5285232) refuses any key that
 * looks personal, and this file builds nothing but its allowed keys.
 *
 * Follows JetNine's src/lib/leads/pointer.ts (OPS-373). Counts are R2 markers here, because MMG
 * Law has no D1 in production yet and its database fails part of the day (OPS-345).
 *
 * OPS-661: a pointer may carry one more key, `channel` ("Google Ads"), left out when the enquiry was
 * not from an ad. The receiver must allow it first (OPS-671, AlwayzLegit-Crew intake/src/validate.ts),
 * and the Leads board needs its Channel select (OPS-672), or crew-intake refuses the pointer.
 */
import { getCloudflareContext } from "@opennextjs/cloudflare";

import { siteUrl } from "@/lib/seo/canonical";

import type { LeadChannelWord } from "./channel";
import { recordLeadEvent, type LeadEventKind } from "./lead-events";
import { SLA_TARGET_MINUTES } from "./sla";

export type PointerResult =
  | { ok: true; pageId: string }
  | { ok: false; reason: string };
export type LeadsBinding = {
  createLead(input: unknown): Promise<PointerResult>;
  updateLead(input: unknown): Promise<PointerResult>;
};

export type LeadSourceWord = "Form" | "Text";

export type PointerArgs = {
  /** The stored row's id. For a lead that was not stored: "ns-" plus a new uuid. */
  subjectId: string;
  source: LeadSourceWord;
  /** A short label; characters outside the receiver's list are dropped. */
  kind: string;
  receivedAt: Date;
  /** Path of the admin page, no query: "/admin/leads/<id>" or "/admin/leads". */
  adminPath: string;
  status?: "New" | "Not stored";
  /** OPS-661: "Google Ads" when the enquiry came from an ad click. Absent otherwise. */
  channel?: LeadChannelWord;
};

export type PointerDeps = {
  binding: LeadsBinding | null;
  /** NEXT_PUBLIC_SITE_URL, for the admin link. */
  siteBase: string;
  /** True on staging: every pointer is marked as a rehearsal on the board. */
  rehearsal: boolean;
  record: (kind: LeadEventKind, id: string) => Promise<unknown>;
};

const KIND_CHARS = /[^A-Za-z0-9 /_?=.,:()'-]/g;

export function cleanKind(kind: string): string {
  const k = kind.replace(KIND_CHARS, "").trim().slice(0, 80);
  return k || "lead";
}

/** What crew-intake's createLead takes. Nothing a visitor typed goes in. */
export function buildLeadInput(
  args: PointerArgs,
  deps: Pick<PointerDeps, "siteBase" | "rehearsal">,
) {
  return {
    source: args.source,
    kind: cleanKind(args.kind),
    siteRef: args.subjectId,
    adminUrl: `${deps.siteBase.replace(/\/$/, "")}${args.adminPath}`,
    receivedAt: args.receivedAt.toISOString(),
    replyDue: new Date(
      args.receivedAt.getTime() + SLA_TARGET_MINUTES * 60_000,
    ).toISOString(),
    score: null,
    status: args.status ?? "New",
    rehearsal: deps.rehearsal,
    // Left out, never sent as null, so a pointer from a non-ad enquiry is unchanged.
    ...(args.channel ? { channel: args.channel } : {}),
  };
}

/** Sends one pointer. Never throws. A failed send leaves a pointer-failed marker. Returns the page id when sent. */
export async function sendPointerWith(
  deps: PointerDeps,
  args: PointerArgs,
): Promise<string | null> {
  let pageId: string | null = null;
  let reason = "not sent";
  try {
    if (deps.binding) {
      const r = await deps.binding.createLead(buildLeadInput(args, deps));
      if (r.ok) pageId = r.pageId;
      else reason = `refused: ${String(r.reason).slice(0, 60)}`;
    } else {
      reason = "no LEADS binding";
    }
  } catch (err) {
    reason = `failed: ${err instanceof Error ? err.name : "error"}`;
  }
  if (!pageId) {
    console.warn(`[leads] pointer ${reason}`);
    try {
      await deps.record("pointer-failed", args.subjectId);
    } catch {
      // the marker is best effort, the count then reads lower
    }
  }
  return pageId;
}

/** Marks the lead replied on the board. Never throws. */
export async function markFirstReplyWith(
  deps: Pick<PointerDeps, "binding">,
  subjectId: string,
  at: Date,
): Promise<boolean> {
  try {
    if (!deps.binding) return false;
    const r = await deps.binding.updateLead({
      siteRef: subjectId,
      status: "Replied",
      firstReplyAt: at.toISOString(),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Moves the lead's board row to Draft ready (OPS-379), once a reply draft is stored. Never throws.
 * Same shape as markFirstReplyWith: { siteRef, status } only, nothing a visitor typed.
 */
export async function markDraftReadyWith(
  deps: Pick<PointerDeps, "binding">,
  subjectId: string,
): Promise<boolean> {
  try {
    if (!deps.binding) return false;
    const r = await deps.binding.updateLead({
      siteRef: subjectId,
      status: "Draft ready",
    });
    return r.ok;
  } catch {
    return false;
  }
}

// ── Real dependencies, read per request ─────────────────────────────────────

function cfEnv(): { LEADS?: LeadsBinding; LEADS_REHEARSAL?: string } | null {
  try {
    return getCloudflareContext().env as {
      LEADS?: LeadsBinding;
      LEADS_REHEARSAL?: string;
    };
  } catch {
    return null; // not inside a Cloudflare request
  }
}

export function realDeps(): PointerDeps {
  const env = cfEnv();
  return {
    binding: env?.LEADS ?? null,
    siteBase: siteUrl(),
    rehearsal: (env?.LEADS_REHEARSAL ?? process.env.LEADS_REHEARSAL) === "1",
    record: recordLeadEvent,
  };
}

export function sendPointer(args: PointerArgs): Promise<string | null> {
  return sendPointerWith(realDeps(), args);
}

export function markFirstReply(
  subjectId: string,
  at: Date = new Date(),
): Promise<boolean> {
  return markFirstReplyWith(realDeps(), subjectId, at);
}

export function markDraftReady(subjectId: string): Promise<boolean> {
  return markDraftReadyWith(realDeps(), subjectId);
}
