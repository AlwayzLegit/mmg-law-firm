"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdmin } from "@/lib/auth/require-admin";
import { markOpenDraftUsed } from "@/lib/leads/drafts";

export type DraftActionResult = { ok: true } | { ok: false; error: string };

const Input = z.object({ leadId: z.string().uuid() });

/**
 * Marks a lead's reply draft used (the attorney pressed "Use draft") or dismissed (OPS-379). The
 * draft's text is already in the browser; this only retires the stored draft so the box goes away.
 * Neither action sends anything to the visitor: sending is the existing Send, behind its own press.
 */
async function retire(formData: FormData): Promise<DraftActionResult> {
  await requireAdmin();
  const parsed = Input.safeParse({ leadId: formData.get("leadId") });
  if (!parsed.success) return { ok: false, error: "Invalid lead" };
  const changed = await markOpenDraftUsed(parsed.data.leadId);
  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  return changed ? { ok: true } : { ok: false, error: "No open draft" };
}

export async function applyDraft(
  formData: FormData,
): Promise<DraftActionResult> {
  return retire(formData);
}

export async function dismissDraft(
  formData: FormData,
): Promise<DraftActionResult> {
  return retire(formData);
}
