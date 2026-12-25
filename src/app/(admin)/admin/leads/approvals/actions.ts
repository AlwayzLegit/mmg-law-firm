"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdmin } from "@/lib/auth/require-admin";
import { logAudit } from "@/lib/audit";
import { FIRM } from "@/lib/constants";
import { deliverLeadMessage } from "@/lib/leads/deliver-message";
import { realDraftBucket } from "@/lib/leads/drafts";
import { decideApprovalWith } from "@/lib/leads/replies/approval-decision";
import { APPROVALS_PATH } from "@/lib/leads/replies/approvals";
import { repliesDb, replyFlags } from "@/lib/leads/replies/runtime";

export type ApprovalActionResult = { ok: true } | { ok: false; error: string };

const Input = z.object({
  leadId: z.string().uuid(),
  body: z.string().max(4000).optional(),
});

/**
 * Approve and send, Edit (send the approver's text) and Drop, from the Needs approval view.
 * The role check, the "still waiting" check and the send all happen in decideApprovalWith.
 */
async function decide(
  formData: FormData,
  action: "approve" | "edit" | "drop",
): Promise<ApprovalActionResult> {
  const { user, profile } = await requireAdmin();
  const parsed = Input.safeParse({
    leadId: formData.get("leadId"),
    body: formData.get("body") ?? undefined,
  });
  if (!parsed.success) return { ok: false, error: "Invalid enquiry" };
  const { leadId, body } = parsed.data;

  if (!(await replyFlags()).approvalQueue) {
    return { ok: false, error: "The approval queue is switched off." };
  }
  const db = await repliesDb();
  if (!db) return { ok: false, error: "The approval queue is not available here." };

  const result = await decideApprovalWith(
    {
      db,
      draft: {
        bucket: await realDraftBucket(),
        send: (id, text) =>
          deliverLeadMessage({
            userId: user.id,
            leadId: id,
            channel: "email",
            subject: `Message from ${FIRM.legalName}`,
            body: text,
          }),
        audit: (e) =>
          logAudit({
            actor_id: user.id,
            entity: "leads",
            entity_id: leadId,
            action: e.action,
            diff: e.diff,
          }),
      },
    },
    { leadId, userId: user.id, role: profile.role, action, body },
  );
  revalidatePath(APPROVALS_PATH);
  revalidatePath(`/admin/leads/${leadId}`);
  return result;
}

export async function approveAndSend(formData: FormData): Promise<ApprovalActionResult> {
  return decide(formData, "approve");
}

export async function sendEdited(formData: FormData): Promise<ApprovalActionResult> {
  return decide(formData, "edit");
}

export async function dropApproval(formData: FormData): Promise<ApprovalActionResult> {
  return decide(formData, "drop");
}
