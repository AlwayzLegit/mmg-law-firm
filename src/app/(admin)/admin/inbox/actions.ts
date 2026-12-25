"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdmin } from "@/lib/auth/require-admin";
import { canApprove } from "@/lib/leads/replies/approvals";
import { resolveHeld } from "@/lib/leads/replies/inbound";
import { repliesDb, replyFlags } from "@/lib/leads/replies/runtime";

export type HeldActionResult = { ok: true } | { ok: false; error: string };

const Input = z.object({ id: z.string().min(1).max(64) });

/**
 * Attach (put a held message onto the enquiry its address named) or Dismiss, from the holding
 * list. Owner and staff only: attaching vouches that a message from an unverified or different
 * sender really belongs to that enquiry.
 */
async function resolve(formData: FormData, action: "attach" | "dismiss"): Promise<HeldActionResult> {
  const { user, profile } = await requireAdmin();
  if (!canApprove(profile.role)) {
    return { ok: false, error: "Only an owner or a staff member can attach or dismiss held mail." };
  }
  const parsed = Input.safeParse({ id: formData.get("id") });
  if (!parsed.success) return { ok: false, error: "Invalid message" };
  if (!(await replyFlags()).inbox) return { ok: false, error: "The inbox is switched off." };
  const db = await repliesDb();
  if (!db) return { ok: false, error: "The inbox is not available here." };

  try {
    const result = await resolveHeld(db, { id: parsed.data.id, action, userId: user.id });
    revalidatePath("/admin/inbox");
    if (result.ok && result.leadId) revalidatePath(`/admin/leads/${result.leadId}`);
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  } catch {
    return { ok: false, error: "That did not work. Try again." };
  }
}

export async function attachHeld(formData: FormData): Promise<HeldActionResult> {
  return resolve(formData, "attach");
}

export async function dismissHeld(formData: FormData): Promise<HeldActionResult> {
  return resolve(formData, "dismiss");
}
