/**
 * The decision on a reply draft (OPS-496, MMG Law desk 2). A draft written by the intake assistant
 * (OPS-379) goes out only when a named admin presses Send; the server reads the stored text itself,
 * never a text the browser claims is the draft. Three endings, each recorded once in the draft file
 * (usedBy, outcome) and in the audit log (reply_draft_sent, reply_draft_dropped):
 *
 *   sent         the stored text went out as written
 *   sent-edited  an edited text went out ("Edit then send")
 *   dropped      the admin dropped it; nothing went out
 *
 * A failed send retires nothing, so the draft stays for another try. No message text goes into the
 * audit entry or any log line: the sent text is already in lead_messages.
 *
 * Pure logic with injected dependencies, so the rules are tested without a database or a bucket
 * and the staging selftest runs the same code with a counting sender.
 */
import {
  retireDraftWith,
  openDraftWith,
  readStoredDraftWith,
  type DraftBucket,
  type DraftOutcome,
} from "./drafts";

export const MAX_SEND_CHARS = 2000;

export type DraftAuditEntry = {
  action: "reply_draft_sent" | "reply_draft_dropped";
  diff: { outcome: DraftOutcome; edited: boolean };
};

export type DraftDecisionDeps = {
  bucket: DraftBucket | null;
  /** Sends the text to the lead by email through the same path as the compose Send. */
  send(
    leadId: string,
    body: string,
  ): Promise<{ ok: true } | { ok: false; error?: string }>;
  audit(entry: DraftAuditEntry): void;
};

export type DraftDecisionInput = {
  leadId: string;
  actorId: string;
  action: "send" | "dropped";
  /** With action "send": the text to send instead of the stored one. */
  editedBody?: string;
};

export type DraftDecisionResult =
  | { ok: true; outcome: DraftOutcome }
  | { ok: false; error: string };

export const NO_OPEN_DRAFT = "No open draft";

function ended(
  outcome: DraftOutcome,
): Pick<DraftAuditEntry, "action" | "diff"> {
  return {
    action: outcome === "dropped" ? "reply_draft_dropped" : "reply_draft_sent",
    diff: { outcome, edited: outcome === "sent-edited" },
  };
}

export async function decideDraftWith(
  deps: DraftDecisionDeps,
  input: DraftDecisionInput,
): Promise<DraftDecisionResult> {
  // openDraftWith, so a note to the staff kept as a draft by an older version is never sent.
  const draft = await openDraftWith(deps.bucket, input.leadId);
  if (!draft) {
    return { ok: false, error: NO_OPEN_DRAFT };
  }

  if (input.action === "dropped") {
    const retired = await retireDraftWith(deps.bucket, input.leadId, {
      by: input.actorId,
      outcome: "dropped",
    });
    if (!retired) return { ok: false, error: NO_OPEN_DRAFT };
    deps.audit(ended("dropped"));
    return { ok: true, outcome: "dropped" };
  }

  const text = (input.editedBody ?? draft.body).trim();
  if (text.length < 1 || text.length > MAX_SEND_CHARS) {
    return {
      ok: false,
      error: `The message must be 1 to ${MAX_SEND_CHARS} characters.`,
    };
  }
  const outcome: DraftOutcome =
    text === draft.body.trim() ? "sent" : "sent-edited";

  const sent = await deps.send(input.leadId, text);
  if (!sent.ok) {
    // Nothing is retired: the draft stays open for another try.
    return { ok: false, error: sent.error ?? "Message failed to send." };
  }
  await retireDraftWith(deps.bucket, input.leadId, {
    by: input.actorId,
    outcome,
  });
  deps.audit(ended(outcome));
  return { ok: true, outcome };
}

/**
 * The compose-box path: the admin pressed "Edit then send", the message went out through the
 * normal Send, and now the draft it came from is retired and logged. The outcome follows what was
 * actually sent. Never throws; false when there was no open draft to retire.
 */
export async function recordDraftSentWith(
  deps: Pick<DraftDecisionDeps, "bucket" | "audit">,
  input: { leadId: string; actorId: string; sentBody: string },
): Promise<boolean> {
  try {
    const draft = await readStoredDraftWith(deps.bucket, input.leadId);
    if (!draft || draft.usedAt !== null) return false;
    const outcome: DraftOutcome =
      input.sentBody.trim() === draft.body.trim() ? "sent" : "sent-edited";
    const retired = await retireDraftWith(deps.bucket, input.leadId, {
      by: input.actorId,
      outcome,
    });
    if (!retired) return false;
    deps.audit(ended(outcome));
    return true;
  } catch {
    return false;
  }
}
