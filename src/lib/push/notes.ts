// The notice text for each MMG Law desk event (OPS-495). Every function returns a DeskNote whose
// words come from fixed phrases, a case type slug, a city slug and minutes: nothing a visitor typed
// (a name, a phone number, an email address or a message) ever goes into a push, because the
// payload passes through Google's, Apple's or Mozilla's push service and shows on a lock screen.
import { SLA_TARGET_MINUTES } from "@/lib/leads/sla";

import type { DeskNote } from "./desk-push";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+){0,6}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** "car-accidents" to "car accidents". Anything that is not a plain slug gives "". */
export function caseWords(slug: string | null | undefined): string {
  return slug && slug.length <= 60 && SLUG.test(slug) ? slug.replace(/-/g, " ") : "";
}

/** "los-angeles" to "Los Angeles". Anything that is not a plain slug gives "". */
export function cityWords(slug: string | null | undefined): string {
  if (!slug || slug.length > 60 || !SLUG.test(slug)) return "";
  return slug
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function minutesSince(at: Date | string | null | undefined, now: Date): number {
  if (!at) return 0;
  const t = typeof at === "string" ? new Date(at).getTime() : at.getTime();
  return Number.isFinite(t) ? Math.max(0, Math.floor((now.getTime() - t) / 60_000)) : 0;
}

/** "Call back due in 14 min" or "Call back overdue by 3 min", from the 15 minute target. */
export function callBackWords(receivedAt: Date | string | null | undefined, now: Date): string {
  const left = SLA_TARGET_MINUTES - minutesSince(receivedAt, now);
  return left >= 0 ? `Call back due in ${left} min.` : `Call back overdue by ${-left} min.`;
}

function leadPath(id: string): string {
  return ID.test(id) ? `/admin/leads/${id}` : "/admin/leads";
}

/**
 * A new stored enquiry. When the leads desk wrote a reply draft, the notice says it waits for
 * approval: tapping it opens the lead, where Send draft, Edit then send and Drop sit (OPS-496).
 */
export function leadNote(a: {
  id: string;
  practiceArea?: string | null;
  city?: string | null;
  drafted: boolean;
  receivedAt?: Date | string | null;
  now?: Date;
}): DeskNote {
  const what = [caseWords(a.practiceArea), cityWords(a.city)].filter(Boolean).join(", ");
  const due = callBackWords(a.receivedAt ?? a.now ?? new Date(), a.now ?? new Date());
  return {
    kind: "lead",
    entity: "leads",
    entityId: a.id,
    title: what ? `New lead: ${what}` : "New lead",
    body: a.drafted ? `Reply draft ready for your approval. ${due}` : due,
    path: leadPath(a.id),
    tag: `lead-${a.id}`,
    ttlSeconds: 4 * 3600,
  };
}

/** A lead texted back. The text itself stays in the admin. */
export function textNote(a: { leadId: string }): DeskNote {
  return {
    kind: "lead_message",
    entity: "leads",
    entityId: a.leadId,
    title: "New text from a lead",
    body: "Open the lead to read it and reply.",
    path: leadPath(a.leadId),
    tag: `lead-text-${a.leadId}`,
    ttlSeconds: 12 * 3600,
  };
}

/** Leads still marked new past the 15 minute target (the sla-alerts cron). */
export function slaNote(a: { count: number; oldestMinutes: number }): DeskNote {
  const n = Math.max(1, Math.floor(a.count));
  return {
    kind: "lead_sla",
    entity: "leads",
    entityId: null,
    title: n === 1 ? "A lead is waiting" : `${n} leads are waiting`,
    body: `Still marked new after ${Math.max(0, Math.floor(a.oldestMinutes))} min.`,
    path: "/admin/leads",
    tag: "lead-sla",
    ttlSeconds: 2 * 3600,
  };
}

/** The Settings button, to one admin's own devices. */
export function testNote(): DeskNote {
  return {
    kind: "test",
    entity: "push_devices",
    entityId: null,
    title: "Test alert",
    body: "Phone alerts work on this device.",
    path: "/admin/settings",
    tag: "test",
    ttlSeconds: 600,
  };
}
