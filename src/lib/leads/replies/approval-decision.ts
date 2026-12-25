/**
 * The three presses in the Needs approval view (docs/lead-replies.md):
 *
 *   approve  the stored draft goes out as written
 *   edit     the approver's own text goes out (in place of the draft, or where no draft was made)
 *   drop     nothing goes out; the draft, when there is one, is retired
 *
 * Only an owner or a staff member may press any of them, and only while the enquiry still
 * waits. The role is checked here, on the server, whatever the page showed. Sending runs
 * through the same path as every admin reply (deliverLeadMessage), so the message is logged,
 * audited and held back by the staging recipient guard like any other.
 *
 * Pure logic with injected dependencies.
 */
import {
  MAX_SEND_CHARS,
  NO_OPEN_DRAFT,
  decideDraftWith,
  type DraftDecisionDeps,
} from "@/lib/leads/draft-decision";
import { openDraftWith } from "@/lib/leads/drafts";

import { NOT_APPROVER, canApprove, closeApproval, isPending } from "./approvals";
import type { Db } from "./store";

export const NOT_WAITING = "This enquiry is no longer waiting for approval.";
export const NO_DRAFT_TO_APPROVE =
  "There is no draft to approve. Use Edit to write the reply, or Drop.";

export type ApprovalDecisionDeps = {
  db: Db;
  /** The draft file, its sender and its audit writer (the same ones the enquiry page uses). */
  draft: DraftDecisionDeps;
};

export type ApprovalDecisionInput = {
  leadId: string;
  userId: string;
  role: string;
  action: "approve" | "edit" | "drop";
  /** With "edit": the text to send. */
  body?: string;
};

export type ApprovalDecisionResult = { ok: true } | { ok: false; error: string };

export async function decideApprovalWith(
  deps: ApprovalDecisionDeps,
  input: ApprovalDecisionInput,
  now: Date = new Date(),
): Promise<ApprovalDecisionResult> {
  if (!canApprove(input.role)) return { ok: false, error: NOT_APPROVER };
  if (!(await isPending(deps.db, input.leadId))) return { ok: false, error: NOT_WAITING };

  const { leadId, userId } = input;
  const open = await openDraftWith(deps.draft.bucket, leadId);

  if (input.action === "drop") {
    if (open) {
      const dropped = await decideDraftWith(deps.draft, { leadId, actorId: userId, action: "dropped" });
      if (!dropped.ok && dropped.error !== NO_OPEN_DRAFT) return dropped;
    }
    await closeApproval(deps.db, { leadId, outcome: "dropped", userId }, now);
    return { ok: true };
  }

  if (input.action === "approve") {
    if (!open) return { ok: false, error: NO_DRAFT_TO_APPROVE };
    const sent = await decideDraftWith(deps.draft, { leadId, actorId: userId, action: "send" });
    if (!sent.ok) return sent;
    await closeApproval(deps.db, { leadId, outcome: "sent", userId }, now);
    return { ok: true };
  }

  const text = (input.body ?? "").trim();
  if (text.length < 1 || text.length > MAX_SEND_CHARS) {
    return { ok: false, error: `The message must be 1 to ${MAX_SEND_CHARS} characters.` };
  }
  if (open) {
    const sent = await decideDraftWith(deps.draft, {
      leadId,
      actorId: userId,
      action: "send",
      editedBody: text,
    });
    if (!sent.ok) return sent;
  } else {
    const sent = await deps.draft.send(leadId, text);
    if (!sent.ok) return { ok: false, error: sent.error ?? "Message failed to send." };
  }
  await closeApproval(deps.db, { leadId, outcome: "sent", userId }, now);
  return { ok: true };
}
