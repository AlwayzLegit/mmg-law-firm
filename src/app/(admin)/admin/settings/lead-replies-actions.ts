"use server";

import { revalidatePath } from "next/cache";

import { requireAdmin } from "@/lib/auth/require-admin";
import { logAudit } from "@/lib/audit";
import {
  cleanFromName,
  fromEmailProblem,
  parseApprovers,
  saveApprovers,
  saveClientSender,
} from "@/lib/leads/replies/reply-settings";
import { repliesDb } from "@/lib/leads/replies/runtime";

export type ReplySettingsResult = { ok: true } | { ok: false; error: string };

const OWNER_ONLY = "Only an owner can change these settings.";
const NO_STORE = "These settings cannot be saved on this site yet.";

/** Who is emailed when a reply waits for approval. An empty box clears the list. */
export async function saveApproverEmails(formData: FormData): Promise<ReplySettingsResult> {
  const { user, profile } = await requireAdmin();
  if (profile.role !== "owner") return { ok: false, error: OWNER_ONLY };
  const emails = parseApprovers(String(formData.get("emails") ?? ""));
  if (!emails) return { ok: false, error: "One of those is not an email address." };
  const db = await repliesDb();
  if (!db) return { ok: false, error: NO_STORE };
  try {
    await saveApprovers(db, emails, user.id);
  } catch {
    return { ok: false, error: NO_STORE };
  }
  // The count only: the addresses themselves stay out of the audit log.
  logAudit({
    actor_id: user.id,
    entity: "lead_reply_settings",
    entity_id: null,
    action: "approvers_updated",
    diff: { count: emails.length },
  });
  revalidatePath("/admin/settings");
  return { ok: true };
}

/** The From name and address of client-facing mail. Both empty: back to the default. */
export async function saveClientFrom(formData: FormData): Promise<ReplySettingsResult> {
  const { user, profile } = await requireAdmin();
  if (profile.role !== "owner") return { ok: false, error: OWNER_ONLY };
  const name = cleanFromName(String(formData.get("name") ?? ""));
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  if (email) {
    const problem = fromEmailProblem(email);
    if (problem) return { ok: false, error: problem };
  }
  const db = await repliesDb();
  if (!db) return { ok: false, error: NO_STORE };
  try {
    await saveClientSender(db, { name: name || null, email: email || null }, user.id);
  } catch {
    return { ok: false, error: NO_STORE };
  }
  logAudit({
    actor_id: user.id,
    entity: "lead_reply_settings",
    entity_id: null,
    action: "client_sender_updated",
    diff: { nameSet: Boolean(name), emailSet: Boolean(email) },
  });
  revalidatePath("/admin/settings");
  return { ok: true };
}
