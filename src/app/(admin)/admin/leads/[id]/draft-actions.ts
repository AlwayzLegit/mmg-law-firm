"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdmin } from "@/lib/auth/require-admin";
import { logAudit } from "@/lib/audit";
import { FIRM } from "@/lib/constants";
import { deliverLeadMessage } from "@/lib/leads/deliver-message";
import {
  decideDraftWith,
  type DraftDecisionDeps,
} from "@/lib/leads/draft-decision";
import { realDraftBucket } from "@/lib/leads/drafts";

export type DraftActionResult = { ok: true } | { ok: false; error: string };

const Input = z.object({ leadId: z.string().uuid() });

/**
 * The two presses on a reply draft (OPS-496). "Send draft" emails the stored draft, read from the
 * server's own bucket, never a text the browser sends; the draft is retired only after the email
 * really went out, and who and when are logged. "Drop" retires it without sending anything.
 * "Edit then send" is the compose box plus the normal Send (sendLeadMessage with fromDraft).
 */
async function decide(
  formData: FormData,
  action: "send" | "dropped",
): Promise<DraftActionResult> {
  const { user } = await requireAdmin();
  const parsed = Input.safeParse({ leadId: formData.get("leadId") });
  if (!parsed.success) return { ok: false, error: "Invalid lead" };
  const { leadId } = parsed.data;

  const deps: DraftDecisionDeps = {
    bucket: await realDraftBucket(),
    send: (id, body) =>
      deliverLeadMessage({
        userId: user.id,
        leadId: id,
        channel: "email",
        subject: `Message from ${FIRM.legalName}`,
        body,
      }),
    audit: (e) =>
      logAudit({
        actor_id: user.id,
        entity: "leads",
        entity_id: leadId,
        action: e.action,
        diff: e.diff,
      }),
  };
  const result = await decideDraftWith(deps, {
    leadId,
    actorId: user.id,
    action,
  });
  revalidatePath(`/admin/leads/${leadId}`);
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export async function sendDraft(
  formData: FormData,
): Promise<DraftActionResult> {
  return decide(formData, "send");
}

export async function dropDraft(
  formData: FormData,
): Promise<DraftActionResult> {
  return decide(formData, "dropped");
}
