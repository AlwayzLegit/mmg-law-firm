"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { logAudit } from "@/lib/audit";
import { requireAdmin } from "@/lib/auth/require-admin";
import {
  ANONYMIZED_LEAD_FIELDS,
  CONFIRM_WORD,
  anonymizeLeadWith,
  type AnonymizeClient,
} from "@/lib/leads/anonymize";
import { deleteStoredDraft } from "@/lib/leads/drafts";
import { deleteStoredPrep } from "@/lib/leads/intake-prep-store";
import { scrubLeadReplyData } from "@/lib/leads/replies/site";
import { getServerSupabase } from "@/lib/supabase/server";

export type PrivacyActionResult = { ok: true } | { ok: false; error: string };

const Input = z.object({
  leadId: z.string().uuid(),
  confirm: z.literal(CONFIRM_WORD),
});

/**
 * Audit MMG-M19: blanks one person's data on a lead when they ask the firm to
 * delete it (src/lib/leads/anonymize.ts says what is and is not reached).
 * Owner only, confirmed by typing DELETE, and recorded in the audit log by
 * field names only. It cannot be undone.
 */
export async function deleteLeadPersonalData(
  formData: FormData,
): Promise<PrivacyActionResult> {
  const { user, profile } = await requireAdmin();
  if (profile.role !== "owner") {
    return { ok: false, error: "Only an owner can delete personal data." };
  }
  const parsed = Input.safeParse({
    leadId: formData.get("leadId"),
    confirm: formData.get("confirm"),
  });
  if (!parsed.success) {
    return { ok: false, error: `Type ${CONFIRM_WORD} to confirm.` };
  }
  const { leadId } = parsed.data;

  // Held mail, sorting reasons and the rest of the lead reply tables go first: finding them
  // needs the enquiry's email address, which the next step blanks. If this fails nothing has
  // been blanked yet and the owner can run it again.
  const replies = await scrubLeadReplyData(leadId, user.id);
  if (!replies.ok) return { ok: false, error: replies.error };

  const supabase = await getServerSupabase();
  const result = await anonymizeLeadWith(
    supabase as unknown as AnonymizeClient,
    leadId,
  );
  if (!result.ok) return { ok: false, error: result.error };

  const draftDeleted = await deleteStoredDraft(leadId);
  // OPS-497: the intake prep note quotes what the person wrote, so it goes with the draft.
  const prepDeleted = await deleteStoredPrep(leadId);

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: leadId,
    action: "personal_data_deleted",
    diff: {
      fields: Object.keys(ANONYMIZED_LEAD_FIELDS),
      leads: result.leads,
      draft_deleted: draftDeleted,
      prep_deleted: prepDeleted,
      held_mail_blanked: replies.held,
    },
  });

  revalidatePath(`/admin/leads/${leadId}`);
  revalidatePath("/admin/leads");
  revalidatePath("/admin");
  // The stored reply draft can still show the person's words: say so, and let
  // the owner run it again (blanking an already blank lead changes nothing).
  if (!draftDeleted || !prepDeleted) {
    return {
      ok: false,
      error: draftDeleted
        ? "The lead's details are deleted, but its saved intake prep note could not be removed. Try again."
        : "The lead's details are deleted, but its saved reply draft could not be removed. Try again.",
    };
  }
  return { ok: true };
}
