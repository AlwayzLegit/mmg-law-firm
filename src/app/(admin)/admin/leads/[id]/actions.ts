"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdmin } from "@/lib/auth/require-admin";
import { getServerSupabase } from "@/lib/supabase/server";
import { logAudit } from "@/lib/audit";
import { runAfterResponse } from "@/lib/after-response";
import { markFirstReply } from "@/lib/leads/pointer";
import { normalizeTags } from "@/lib/leads/tags";
import {
  deadlineFor,
  ruleForPracticeArea,
  type IntakeChecklist,
} from "@/lib/leads/limitations";

import { LEAD_STATUSES, type LeadStatus } from "./statuses";

const StatusInput = z.object({
  leadId: z.string().uuid(),
  status: z.enum(LEAD_STATUSES),
  rejection_reason: z.string().trim().max(500).optional(),
});

const NoteInput = z.object({
  leadId: z.string().uuid(),
  body: z.string().trim().min(1, "Note can't be empty").max(4000),
});

const ConflictInput = z.object({ leadId: z.string().uuid() });

export type ConflictHit = {
  source: "leads" | "case_results";
  id: string;
  label: string;
  detail: string;
};

export type ActionResult = { ok: true } | { ok: false; error: string };

export async function updateLeadStatus(
  formData: FormData,
): Promise<ActionResult> {
  const { user } = await requireAdmin();

  const parsed = StatusInput.safeParse({
    leadId: formData.get("leadId"),
    status: formData.get("status"),
    rejection_reason: formData.get("rejection_reason") ?? undefined,
  });
  if (!parsed.success) {
    return { ok: false, error: "Invalid input" };
  }

  const supabase = await getServerSupabase();

  const { data: prev, error: prevErr } = await supabase
    .from("leads")
    .select("status")
    .eq("id", parsed.data.leadId)
    .maybeSingle();
  if (prevErr || !prev) {
    return { ok: false, error: prevErr?.message ?? "Lead not found" };
  }

  const updates: Record<string, unknown> = { status: parsed.data.status };
  if (parsed.data.status === "rejected" && parsed.data.rejection_reason) {
    updates.rejection_reason = parsed.data.rejection_reason;
  }
  if (parsed.data.status === "signed" || parsed.data.status === "qualified") {
    updates.assigned_to = user.id;
  }

  const { error: upErr } = await supabase
    .from("leads")
    .update(updates)
    .eq("id", parsed.data.leadId);
  if (upErr) {
    return { ok: false, error: upErr.message };
  }

  // OPS-372: the first move away from "new" is the first reply, marked on the Leads board.
  if (prev.status === "new" && parsed.data.status !== "new") {
    const firstReplyLeadId = parsed.data.leadId;
    runAfterResponse("leads-first-reply", () => markFirstReply(firstReplyLeadId));
  }

  // Best-effort audit log; don't fail the request on this.
  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: "status_change",
    diff: {
      from: prev.status as LeadStatus,
      to: parsed.data.status,
      ...(updates.rejection_reason
        ? { rejection_reason: updates.rejection_reason }
        : {}),
    },
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  revalidatePath("/admin/leads");
  revalidatePath("/admin");
  return { ok: true };
}

export async function runConflictCheck(
  formData: FormData,
): Promise<{ ok: true; hits: ConflictHit[] } | { ok: false; error: string }> {
  const { user } = await requireAdmin();

  const parsed = ConflictInput.safeParse({ leadId: formData.get("leadId") });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  const supabase = await getServerSupabase();

  const { data: subject, error: subjErr } = await supabase
    .from("leads")
    .select("id, full_name, phone, email, description")
    .eq("id", parsed.data.leadId)
    .maybeSingle();
  if (subjErr || !subject) {
    return { ok: false, error: subjErr?.message ?? "Lead not found" };
  }

  const hits: ConflictHit[] = [];

  // Same person, prior contact: name OR phone OR email match on another lead.
  // ILIKE on full_name catches casing differences. Phone is already E.164.
  const nameLike = `%${subject.full_name.replace(/[%_]/g, "")}%`;
  const orParts: string[] = [`full_name.ilike.${nameLike}`];
  if (subject.phone) orParts.push(`phone.eq.${subject.phone}`);
  if (subject.email) orParts.push(`email.eq.${subject.email}`);

  const { data: priorLeads, error: priorErr } = await supabase
    .from("leads")
    .select("id, full_name, phone, email, status, created_at")
    .neq("id", subject.id)
    .or(orParts.join(","))
    .limit(20);
  if (!priorErr && priorLeads) {
    for (const p of priorLeads) {
      hits.push({
        source: "leads",
        id: p.id,
        label: `Prior lead — ${p.full_name}`,
        detail: `${p.phone}${p.email ? ` · ${p.email}` : ""} · status=${p.status} · ${new Date(p.created_at).toLocaleDateString("en-US")}`,
      });
    }
  }

  // Adverse-party check: if the description mentions a name that already
  // appears in our case_results (we may already represent the other side),
  // surface it. We use the lead's own surname as a heuristic — and any
  // multi-word capitalized run from the description.
  const tokens = new Set<string>();
  const surname = subject.full_name.trim().split(/\s+/).slice(-1)[0];
  if (surname && surname.length >= 3) tokens.add(surname);

  if (subject.description) {
    const matches = subject.description.match(
      /\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){0,2}\b/g,
    );
    if (matches) {
      for (const m of matches) tokens.add(m);
    }
  }

  if (tokens.size > 0) {
    for (const tok of tokens) {
      const safe = tok.replace(/[%_]/g, "");
      const { data, error } = await supabase
        .from("case_results")
        .select("id, headline")
        .ilike("headline", `%${safe}%`)
        .limit(5);
      if (!error && data && data.length > 0) {
        for (const r of data) {
          hits.push({
            source: "case_results",
            id: r.id,
            label: `Possible adverse-party match: ${r.headline}`,
            detail: `Token "${tok}" appears in this case-result headline.`,
          });
        }
      }
    }
  }

  // Stamp the conflict_checked_at column so we can see the check ran.
  // Awaited: a Supabase query builder only executes when awaited, so the
  // earlier bare `void` never wrote anything.
  const { error: stampErr } = await supabase
    .from("leads")
    .update({
      conflict_checked_at: new Date().toISOString(),
      conflict_clear: hits.length === 0,
    })
    .eq("id", subject.id);
  if (stampErr) console.warn("[conflict-check] stamp failed:", stampErr.message);

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: subject.id,
    action: "conflict_check",
    diff: { hits: hits.length },
  });

  revalidatePath(`/admin/leads/${subject.id}`);

  return { ok: true, hits };
}

const CONTACT_LOG = {
  called: "📞 Called the client.",
  voicemail: "📞 Left a voicemail.",
  emailed: "✉️ Emailed the client.",
  texted: "💬 Texted the client.",
} as const;

const LogContactInput = z.object({
  leadId: z.string().uuid(),
  kind: z.enum(["called", "voicemail", "emailed", "texted"]),
});

/**
 * One-tap contact logging: appends a standard note and, if the lead is still
 * "new", advances it to "contacted". The fastest way to record a first touch —
 * which is what the response-time analytics measure.
 */
export async function logContact(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();

  const parsed = LogContactInput.safeParse({
    leadId: formData.get("leadId"),
    kind: formData.get("kind"),
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  const supabase = await getServerSupabase();

  const { error: noteErr } = await supabase.from("lead_notes").insert({
    lead_id: parsed.data.leadId,
    author_id: user.id,
    body: CONTACT_LOG[parsed.data.kind],
  });
  if (noteErr) return { ok: false, error: noteErr.message };

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: "note_added",
    diff: { contact: parsed.data.kind },
  });

  // Advance a brand-new lead to "contacted" on first logged touch.
  const { data: lead } = await supabase
    .from("leads")
    .select("status")
    .eq("id", parsed.data.leadId)
    .maybeSingle();
  if (lead?.status === "new") {
    const { error: upErr } = await supabase
      .from("leads")
      .update({ status: "contacted", assigned_to: user.id })
      .eq("id", parsed.data.leadId);
    if (!upErr) {
      // OPS-372: the first logged touch is the first reply, marked on the Leads board.
      const firstReplyLeadId = parsed.data.leadId;
      runAfterResponse("leads-first-reply", () => markFirstReply(firstReplyLeadId));
      logAudit({
        actor_id: user.id,
        entity: "leads",
        entity_id: parsed.data.leadId,
        action: "status_change",
        diff: { from: "new", to: "contacted" },
      });
    }
  }

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  revalidatePath("/admin/leads");
  revalidatePath("/admin/today");
  revalidatePath("/admin");
  return { ok: true };
}

export async function addLeadNote(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();

  const parsed = NoteInput.safeParse({
    leadId: formData.get("leadId"),
    body: formData.get("body"),
  });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid note",
    };
  }

  const supabase = await getServerSupabase();
  const { error } = await supabase.from("lead_notes").insert({
    lead_id: parsed.data.leadId,
    author_id: user.id,
    body: parsed.data.body,
  });
  if (error) {
    return { ok: false, error: error.message };
  }

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: "note_added",
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  return { ok: true };
}

const AssignInput = z.object({
  leadId: z.string().uuid(),
  // A trusted admin's user_id, or empty string to unassign.
  assignee: z.string().uuid().or(z.literal("")),
});

/**
 * Assign a lead to a specific admin (or unassign with an empty value). The
 * assignee must be a current admin_profiles member — we never assign to an
 * arbitrary auth user id.
 */
export async function assignLead(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();

  const parsed = AssignInput.safeParse({
    leadId: formData.get("leadId"),
    assignee: formData.get("assignee") ?? "",
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  const supabase = await getServerSupabase();
  const assignee = parsed.data.assignee || null;

  if (assignee) {
    const { data: admin } = await supabase
      .from("admin_profiles")
      .select("user_id")
      .eq("user_id", assignee)
      .maybeSingle();
    if (!admin) return { ok: false, error: "That admin no longer exists." };
  }

  const { error } = await supabase
    .from("leads")
    .update({ assigned_to: assignee })
    .eq("id", parsed.data.leadId);
  if (error) return { ok: false, error: error.message };

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: assignee ? "assigned" : "unassigned",
    ...(assignee ? { diff: { assigned_to: assignee } } : {}),
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  revalidatePath("/admin/leads");
  return { ok: true };
}

const MergeInput = z.object({
  primaryId: z.string().uuid(),
  duplicateId: z.string().uuid(),
});

/**
 * Merge a duplicate lead into a primary one. Reattaches the duplicate's notes,
 * messages, tasks, and audit history to the primary, stamps the duplicate with
 * merged_into (so it drops out of active views), and records a note on the
 * primary. The duplicate row is kept — not deleted — for an audit trail.
 */
export async function mergeLead(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();

  const parsed = MergeInput.safeParse({
    primaryId: formData.get("primaryId"),
    duplicateId: formData.get("duplicateId"),
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };
  const { primaryId, duplicateId } = parsed.data;
  if (primaryId === duplicateId) {
    return { ok: false, error: "Can't merge a lead into itself." };
  }

  const supabase = await getServerSupabase();

  // Confirm both exist and the duplicate isn't already merged.
  const { data: dup } = await supabase
    .from("leads")
    .select("id, full_name, merged_into")
    .eq("id", duplicateId)
    .maybeSingle();
  if (!dup) return { ok: false, error: "Duplicate lead not found." };
  if (dup.merged_into) {
    return { ok: false, error: "That lead is already merged." };
  }

  // Reattach child records to the primary.
  await supabase
    .from("lead_notes")
    .update({ lead_id: primaryId })
    .eq("lead_id", duplicateId);
  await supabase
    .from("lead_messages")
    .update({ lead_id: primaryId })
    .eq("lead_id", duplicateId);
  await supabase
    .from("tasks")
    .update({ lead_id: primaryId })
    .eq("lead_id", duplicateId);
  await supabase
    .from("audit_log")
    .update({ entity_id: primaryId })
    .eq("entity", "leads")
    .eq("entity_id", duplicateId);

  // Stamp the duplicate and take it out of the active pipeline.
  const { error: stampErr } = await supabase
    .from("leads")
    .update({
      merged_into: primaryId,
      status: "rejected",
      rejection_reason: "Merged into another lead (duplicate).",
    })
    .eq("id", duplicateId);
  if (stampErr) return { ok: false, error: stampErr.message };

  // Leave a trail on the primary.
  await supabase.from("lead_notes").insert({
    lead_id: primaryId,
    author_id: user.id,
    body: `🔗 Merged duplicate lead "${dup.full_name}" into this record.`,
  });

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: primaryId,
    action: "lead_merged",
    diff: { merged_from: duplicateId },
  });

  revalidatePath(`/admin/leads/${primaryId}`);
  revalidatePath("/admin/leads");
  return { ok: true };
}

const FollowUpInput = z.object({
  leadId: z.string().uuid(),
  // datetime-local value ("YYYY-MM-DDTHH:MM") or empty to clear.
  follow_up_at: z.string().trim().optional(),
});

/** Set or clear a lead's follow-up reminder. Empty value clears it. */
export async function setLeadFollowUp(
  formData: FormData,
): Promise<ActionResult> {
  const { user } = await requireAdmin();

  const parsed = FollowUpInput.safeParse({
    leadId: formData.get("leadId"),
    follow_up_at: formData.get("follow_up_at") ?? undefined,
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  let iso: string | null = null;
  if (parsed.data.follow_up_at) {
    const when = new Date(parsed.data.follow_up_at);
    if (Number.isNaN(when.getTime())) {
      return { ok: false, error: "Invalid date." };
    }
    iso = when.toISOString();
  }

  const supabase = await getServerSupabase();
  const { error } = await supabase
    .from("leads")
    .update({ follow_up_at: iso })
    .eq("id", parsed.data.leadId);
  if (error) return { ok: false, error: error.message };

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: iso ? "follow_up_set" : "follow_up_clear",
    ...(iso ? { diff: { follow_up_at: iso } } : {}),
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  revalidatePath("/admin/leads");
  revalidatePath("/admin");
  return { ok: true };
}

const TagsInput = z.object({
  leadId: z.string().uuid(),
  tags: z.array(z.string()).max(50),
});

/** Replace a lead's tag set. Tags are normalized + de-duplicated server-side. */
export async function setLeadTags(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();

  let tags: string[];
  try {
    tags = JSON.parse(String(formData.get("tags") ?? "[]"));
  } catch {
    return { ok: false, error: "Invalid tags" };
  }

  const parsed = TagsInput.safeParse({ leadId: formData.get("leadId"), tags });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  const normalized = normalizeTags(parsed.data.tags);

  const supabase = await getServerSupabase();
  const { error } = await supabase
    .from("leads")
    .update({ tags: normalized })
    .eq("id", parsed.data.leadId);
  if (error) return { ok: false, error: error.message };

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: "tags_updated",
    diff: { tags: normalized },
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  revalidatePath("/admin/leads");
  return { ok: true };
}

const EditNoteInput = z.object({
  leadId: z.string().uuid(),
  noteId: z.string().uuid(),
  body: z.string().trim().min(1, "Note can't be empty").max(4000),
});

/**
 * Edit a note's body. Allowed for the note's author or a firm owner only.
 * Stamps updated_at and audit-logs the change.
 */
export async function editLeadNote(formData: FormData): Promise<ActionResult> {
  const { user, profile } = await requireAdmin();

  const parsed = EditNoteInput.safeParse({
    leadId: formData.get("leadId"),
    noteId: formData.get("noteId"),
    body: formData.get("body"),
  });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input",
    };
  }

  const supabase = await getServerSupabase();
  const { data: note } = await supabase
    .from("lead_notes")
    .select("id, author_id, lead_id")
    .eq("id", parsed.data.noteId)
    .maybeSingle();
  if (!note || note.lead_id !== parsed.data.leadId) {
    return { ok: false, error: "Note not found." };
  }
  if (note.author_id !== user.id && profile.role !== "owner") {
    return { ok: false, error: "You can only edit your own notes." };
  }

  const { error } = await supabase
    .from("lead_notes")
    .update({ body: parsed.data.body, updated_at: new Date().toISOString() })
    .eq("id", parsed.data.noteId);
  if (error) return { ok: false, error: error.message };

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: "note_edited",
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  return { ok: true };
}

const PinNoteInput = z.object({
  leadId: z.string().uuid(),
  noteId: z.string().uuid(),
  pinned: z.enum(["0", "1"]),
});

/**
 * Pin or unpin a note. Any admin may pin — it's an organizational action that
 * doesn't alter the note's content, so it isn't restricted to the author.
 */
export async function togglePinNote(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();

  const parsed = PinNoteInput.safeParse({
    leadId: formData.get("leadId"),
    noteId: formData.get("noteId"),
    pinned: formData.get("pinned"),
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  const supabase = await getServerSupabase();
  const { data: note } = await supabase
    .from("lead_notes")
    .select("id, lead_id")
    .eq("id", parsed.data.noteId)
    .maybeSingle();
  if (!note || note.lead_id !== parsed.data.leadId) {
    return { ok: false, error: "Note not found." };
  }

  const { error } = await supabase
    .from("lead_notes")
    .update({ is_pinned: parsed.data.pinned === "1" })
    .eq("id", parsed.data.noteId);
  if (error) return { ok: false, error: error.message };

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: parsed.data.pinned === "1" ? "note_pinned" : "note_unpinned",
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  return { ok: true };
}

const DeleteNoteInput = z.object({
  leadId: z.string().uuid(),
  noteId: z.string().uuid(),
});

/**
 * Delete a lead note. Allowed for the note's author or a firm owner only —
 * staff can't remove each other's notes. Audit-logged.
 */
export async function deleteLeadNote(
  formData: FormData,
): Promise<ActionResult> {
  const { user, profile } = await requireAdmin();

  const parsed = DeleteNoteInput.safeParse({
    leadId: formData.get("leadId"),
    noteId: formData.get("noteId"),
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  const supabase = await getServerSupabase();
  const { data: note } = await supabase
    .from("lead_notes")
    .select("id, author_id, lead_id")
    .eq("id", parsed.data.noteId)
    .maybeSingle();
  if (!note || note.lead_id !== parsed.data.leadId) {
    return { ok: false, error: "Note not found." };
  }
  if (note.author_id !== user.id && profile.role !== "owner") {
    return { ok: false, error: "You can only delete your own notes." };
  }

  const { error } = await supabase
    .from("lead_notes")
    .delete()
    .eq("id", parsed.data.noteId);
  if (error) return { ok: false, error: error.message };

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: "note_deleted",
  });

  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  return { ok: true };
}

const CaseInput = z.object({
  leadId: z.string().uuid(),
  practice_area_id: z.string().uuid().nullable(),
  county_id: z.string().uuid().nullable(),
  city_id: z.string().uuid().nullable(),
  incident_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
});

/**
 * Set the case facts the public form left blank: practice area, county,
 * city, incident date. Any admin; the city must belong to the county when
 * both are set. Audited as `case_updated` with the changed fields.
 */
export async function updateLeadCase(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();
  const nul = (v: FormDataEntryValue | null) =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : null;

  const parsed = CaseInput.safeParse({
    leadId: formData.get("leadId"),
    practice_area_id: nul(formData.get("practice_area_id")),
    county_id: nul(formData.get("county_id")),
    city_id: nul(formData.get("city_id")),
    incident_date: nul(formData.get("incident_date")),
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };
  const d = parsed.data;

  if (d.incident_date && new Date(d.incident_date).getTime() > Date.now()) {
    return { ok: false, error: "Incident date can't be in the future." };
  }

  const supabase = await getServerSupabase();
  if (d.city_id) {
    const { data: city } = await supabase
      .from("cities")
      .select("id, county_id")
      .eq("id", d.city_id)
      .maybeSingle();
    if (!city) return { ok: false, error: "Unknown city." };
    if (d.county_id && city.county_id !== d.county_id) {
      return { ok: false, error: "That city isn't in the selected county." };
    }
    // A city implies its county.
    d.county_id = d.county_id ?? (city.county_id as string | null);
  }

  const { error } = await supabase
    .from("leads")
    .update({
      practice_area_id: d.practice_area_id,
      county_id: d.county_id,
      city_id: d.city_id,
      incident_date: d.incident_date,
    })
    .eq("id", d.leadId);
  if (error) return { ok: false, error: error.message };

  await syncLimitationsTask(supabase, d.leadId, user.id);

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: d.leadId,
    action: "case_updated",
    diff: {
      practice_area_id: d.practice_area_id,
      county_id: d.county_id,
      city_id: d.city_id,
      incident_date: d.incident_date,
    },
  });

  revalidatePath(`/admin/leads/${d.leadId}`);
  revalidatePath("/admin/leads");
  revalidatePath("/admin/analytics");
  revalidatePath("/admin/today");
  return { ok: true };
}

const SOL_TASK_PREFIX = "Statute of limitations";

/**
 * Keep one open "Statute of limitations" task per lead in step with the
 * estimated deadline: due 60 days before it, assigned to whoever saved the
 * case details. Replaces an earlier open SOL task if the estimate changed.
 * No task when there is no incident date or the deadline has passed.
 */
async function syncLimitationsTask(
  supabase: Awaited<ReturnType<typeof getServerSupabase>>,
  leadId: string,
  userId: string,
): Promise<void> {
  const { data: lead } = await supabase
    .from("leads")
    .select("incident_date, intake, practice_areas(slug)")
    .eq("id", leadId)
    .maybeSingle();
  if (!lead) return;
  const slug =
    (lead.practice_areas as { slug: string } | { slug: string }[] | null) ?? null;
  const paSlug = Array.isArray(slug) ? slug[0]?.slug : slug?.slug;
  const intake = (lead.intake ?? {}) as IntakeChecklist;
  const deadline = deadlineFor(
    lead.incident_date as string | null,
    ruleForPracticeArea(paSlug, { governmentEntity: intake.government_entity }),
  );

  const { data: existing } = await supabase
    .from("tasks")
    .select("id, title, due_at")
    .eq("lead_id", leadId)
    .eq("done", false)
    .ilike("title", SOL_TASK_PREFIX + "%")
    .limit(1)
    .maybeSingle();

  if (!deadline || deadline.tone === "passed") {
    if (existing) await supabase.from("tasks").delete().eq("id", existing.id);
    return;
  }

  const due = new Date(deadline.date + "T16:00:00Z"); // 9 am Pacific-ish
  due.setUTCDate(due.getUTCDate() - 60);
  const title = `${SOL_TASK_PREFIX} — ${deadline.rule.label} — est. ${deadline.date}`;

  if (existing) {
    if (existing.title === title) return;
    await supabase
      .from("tasks")
      .update({ title, due_at: due.toISOString() })
      .eq("id", existing.id);
    return;
  }
  await supabase.from("tasks").insert({
    lead_id: leadId,
    title,
    due_at: due.toISOString(),
    assigned_to: userId,
    created_by: userId,
  });
}

const IntakeInput = z.object({
  leadId: z.string().uuid(),
  intake: z.string().max(2000),
});

const INTAKE_KEYS = new Set([
  "government_entity",
  "treated_medically",
  "police_report",
  "insurance_info",
  "evidence_collected",
  "retainer_signed",
]);

/** Save the intake checklist (booleans only) and re-sync the SOL task. */
export async function updateLeadIntake(formData: FormData): Promise<ActionResult> {
  const { user } = await requireAdmin();
  const parsed = IntakeInput.safeParse({
    leadId: formData.get("leadId"),
    intake: formData.get("intake"),
  });
  if (!parsed.success) return { ok: false, error: "Invalid input" };

  let raw: unknown;
  try {
    raw = JSON.parse(parsed.data.intake);
  } catch {
    return { ok: false, error: "Invalid checklist." };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Invalid checklist." };
  }
  const intake: IntakeChecklist = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (INTAKE_KEYS.has(k) && typeof v === "boolean") {
      (intake as Record<string, boolean>)[k] = v;
    }
  }

  const supabase = await getServerSupabase();
  const { error } = await supabase
    .from("leads")
    .update({ intake })
    .eq("id", parsed.data.leadId);
  if (error) return { ok: false, error: error.message };

  await syncLimitationsTask(supabase, parsed.data.leadId, user.id);

  logAudit({
    actor_id: user.id,
    entity: "leads",
    entity_id: parsed.data.leadId,
    action: "intake_updated",
    diff: intake,
  });
  revalidatePath(`/admin/leads/${parsed.data.leadId}`);
  revalidatePath("/admin/today");
  return { ok: true };
}
