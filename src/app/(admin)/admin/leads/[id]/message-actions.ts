"use server";

import { z } from "zod";

import { requireAdmin } from "@/lib/auth/require-admin";
import { logAudit } from "@/lib/audit";
import { recordDraftSentWith } from "@/lib/leads/draft-decision";
import { realDraftBucket } from "@/lib/leads/drafts";
import { deliverLeadMessage } from "@/lib/leads/deliver-message";
import { approvalBlock, settleApproval } from "@/lib/leads/replies/site";

export type ActionResult = { ok: true } | { ok: false; error: string };

const MessageInput = z.object({
  leadId: z.string().uuid(),
  channel: z.enum(["sms", "email"]),
  subject: z.string().trim().max(200).optional(),
  body: z.string().trim().min(1, "Message can't be empty").max(2000),
});

/**
 * Send an SMS or email to a lead and log it to the lead's message thread (see deliverLeadMessage).
 * With the form field fromDraft = "1" (the compose box was filled by "Edit then send", OPS-496) a
 * successful send also retires the reply draft it came from and records who sent it and whether it
 * was edited. A send without fromDraft is unchanged.
 */
export async function sendLeadMessage(
  formData: FormData,
): Promise<ActionResult> {
  const { user, profile } = await requireAdmin();

  const parsed = MessageInput.safeParse({
    leadId: formData.get("leadId"),
    channel: formData.get("channel"),
    subject: formData.get("subject") ?? undefined,
    body: formData.get("body"),
  });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input",
    };
  }
  const { leadId, channel, subject, body } = parsed.data;

  // An enquiry waiting in the approval queue: only an owner or staff writes to the person.
  const blocked = await approvalBlock(leadId, profile.role);
  if (blocked) return { ok: false, error: blocked };

  const result = await deliverLeadMessage({
    userId: user.id,
    leadId,
    channel,
    subject,
    body,
  });

  if (result.ok) await settleApproval(leadId, "sent", user.id);

  if (result.ok && formData.get("fromDraft") === "1") {
    await recordDraftSentWith(
      {
        bucket: await realDraftBucket(),
        audit: (e) =>
          logAudit({
            actor_id: user.id,
            entity: "leads",
            entity_id: leadId,
            action: e.action,
            diff: e.diff,
          }),
      },
      { leadId, actorId: user.id, sentBody: body },
    );
  }
  return result;
}
