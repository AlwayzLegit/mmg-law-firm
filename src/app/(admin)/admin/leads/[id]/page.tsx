import { notFound } from "next/navigation";

import { channelOf } from "@/lib/analytics/attribution";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Copy, Mail, Phone } from "lucide-react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { requireAdmin } from "@/lib/auth/require-admin";
import { getTagVocabulary } from "@/lib/data/lead-tags";
import {
  getLeadQueueIds,
  neighborsOf,
  parseLeadFilters,
} from "@/lib/data/lead-queue";
import { getServerSupabase } from "@/lib/supabase/server";

import AssignControl, { type AdminOption } from "./assign-control";
import ConflictCheckButton from "./conflict-check";
import FollowUpControl from "./follow-up-control";
import CaseControl from "./case-control";
import IntakeControl from "./intake-control";
import IntakePrepCard from "./intake-prep-card";
import DeadlineBadge from "@/components/admin/deadline-badge";
import {
  deadlineFor,
  ruleForPracticeArea,
  type IntakeChecklist,
} from "@/lib/leads/limitations";
import {
  MESSAGE_TEMPLATES,
  type MessageTemplate,
} from "@/lib/data/message-templates";
import { readOpenDraft } from "@/lib/leads/drafts";
import { noDraftWhy } from "@/lib/leads/no-draft";
import { readPrep } from "@/lib/leads/intake-prep-store";
import { REASON_LABELS } from "@/lib/leads/replies/sorting-rules";
import { leadSortView, markLeadRead } from "@/lib/leads/replies/site";

import LeadActivity, { type ActivityEvent } from "./lead-activity";
import LeadMessages, { type LeadMessage } from "./lead-messages";
import MergeButton from "./merge-button";
import PrivacyControl from "./privacy-control";
import NoteCompose from "./note-compose";
import NoteItem from "./note-item";
import QuickLog from "./quick-log";
import StatusControl from "./status-control";
import TagsControl from "./tags-control";
import {
  TaskList,
  AddTaskForm,
  type TaskItem,
} from "../../tasks/task-ui";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string }>;
};

export default async function LeadDetailPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { from } = await searchParams;
  const { user, profile } = await requireAdmin();
  const supabase = await getServerSupabase();

  const { data: lead, error } = await supabase
    .from("leads")
    .select(
      `
        *,
        practice_areas(name, slug),
        counties(name),
        cities(name)
      `,
    )
    .eq("id", id)
    .maybeSingle();

  if (error) throw error;
  if (!lead) notFound();

  const intake = ((lead.intake as IntakeChecklist | null) ?? {}) as IntakeChecklist;
  const paSlug =
    (lead.practice_areas as { slug?: string } | null)?.slug ?? null;
  const limitationRule = ruleForPracticeArea(paSlug, {
    governmentEntity: intake.government_entity,
  });
  const deadline = deadlineFor(
    lead.incident_date as string | null,
    limitationRule,
  );

  // Option lists for the editable Case card.
  const [{ data: paOptions }, { data: countyOptions }, { data: cityOptions }] =
    await Promise.all([
      supabase.from("practice_areas").select("id, name").order("name"),
      supabase.from("counties").select("id, name").order("name"),
      supabase.from("cities").select("id, name, county_id").order("name"),
    ]);

  // Other submissions from the same person — same phone or email. Two
  // parameterized .eq() queries (deduped) avoid any .or() filter injection
  // from stored values.
  type Related = {
    id: string;
    full_name: string;
    status: string;
    created_at: string;
    phone: string | null;
    email: string | null;
  };
  const relatedMap = new Map<string, Related>();
  if (lead.phone) {
    const { data } = await supabase
      .from("leads")
      .select("id, full_name, status, created_at, phone, email")
      .eq("phone", lead.phone)
      .neq("id", id)
      .is("merged_into", null)
      .order("created_at", { ascending: false })
      .limit(10);
    for (const r of (data ?? []) as Related[]) relatedMap.set(r.id, r);
  }
  if (lead.email) {
    const { data } = await supabase
      .from("leads")
      .select("id, full_name, status, created_at, phone, email")
      .eq("email", lead.email)
      .neq("id", id)
      .is("merged_into", null)
      .order("created_at", { ascending: false })
      .limit(10);
    for (const r of (data ?? []) as Related[]) relatedMap.set(r.id, r);
  }
  const related = [...relatedMap.values()]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 8);

  const tagVocabulary = await getTagVocabulary(supabase);

  // Prev/next navigation through the filtered queue the admin came from.
  const fromQs = (from ?? "").slice(0, 400);
  let neighbors = {
    prevId: null as string | null,
    nextId: null as string | null,
    index: -1,
    total: 0,
  };
  if (fromQs) {
    const filters = parseLeadFilters(new URLSearchParams(fromQs));
    const ids = await getLeadQueueIds(supabase, filters, user.id);
    neighbors = neighborsOf(ids, id);
  }
  const neighborHref = (nid: string) =>
    `/admin/leads/${nid}${fromQs ? `?from=${encodeURIComponent(fromQs)}` : ""}`;
  const backHref = `/admin/leads${fromQs ? `?${fromQs}` : ""}`;

  const { data: notes } = await supabase
    .from("lead_notes")
    .select("id, body, author_id, created_at, updated_at, is_pinned")
    .eq("lead_id", id)
    .order("is_pinned", { ascending: false })
    .order("created_at", { ascending: false });

  // Admins available as lead assignees.
  const { data: adminRows } = await supabase
    .from("admin_profiles")
    .select("user_id, full_name, role")
    .order("full_name", { ascending: true });
  const admins: AdminOption[] = (adminRows ?? []).map((a) => ({
    userId: a.user_id as string,
    label:
      (a.full_name as string | null) ?? `${a.role} (${a.user_id.slice(0, 8)})`,
  }));
  const assignedLabel =
    admins.find((a) => a.userId === lead.assigned_to)?.label ?? null;

  // Activity timeline from the audit log for this lead.
  const { data: auditRows } = await supabase
    .from("audit_log")
    .select("id, actor_id, action, diff, ts")
    .eq("entity", "leads")
    .eq("entity_id", id)
    .order("ts", { ascending: false })
    .limit(50);
  const actorName = new Map(admins.map((a) => [a.userId, a.label]));

  // Active message templates (DB-managed, with static fallback if none exist).
  const { data: templateRows } = await supabase
    .from("message_templates")
    .select("id, label, channel, subject, body")
    .eq("is_active", true)
    .order("sort_order", { ascending: true });
  const templates =
    templateRows && templateRows.length > 0
      ? (templateRows as MessageTemplate[])
      : MESSAGE_TEMPLATES;

  // Message thread (outbound SMS/email + inbound replies).
  const { data: messageRows } = await supabase
    .from("lead_messages")
    .select(
      "id, channel, direction, subject, body, status, error, author_id, created_at",
    )
    .eq("lead_id", id)
    .order("created_at", { ascending: true })
    .limit(200);
  const messages: LeadMessage[] = (messageRows ?? []).map((m) => ({
    id: m.id as string,
    channel: m.channel as "sms" | "email",
    direction: m.direction as "outbound" | "inbound",
    subject: (m.subject as string | null) ?? null,
    body: m.body as string,
    status: m.status as string,
    error: (m.error as string | null) ?? null,
    createdAt: m.created_at as string,
    authorLabel: m.author_id
      ? (actorName.get(m.author_id as string) ?? "An admin")
      : null,
  }));

  // The reply draft the intake assistant wrote for this lead (OPS-379), when one is unused. It
  // lives in the private bucket, not the database; null on any failure, then no box is shown.
  const openDraft = await readOpenDraft(id);
  const draft = openDraft
    ? { body: openDraft.body, createdAt: openDraft.createdAt }
    : null;
  // No draft, and nobody has written to them yet: say why, so staff know to write the reply.
  const answered = messages.some(
    (m) => m.direction === "outbound" && m.authorLabel !== null,
  );
  const noDraft =
    draft || answered ? null : await noDraftWhy(id, lead.created_at as string);

  // The staff-only intake prep note (OPS-497), from the private bucket like the draft; null on any
  // failure or with the flag off, then the card still shows the open checklist items.
  const prep = await readPrep(id);

  // Automatic lead replies (docs/lead-replies.md): how sorting filed this enquiry (null while
  // sorting is off), and opening the page reads its email replies (nothing while the inbox is off).
  const sortView = await leadSortView(id);
  await markLeadRead(id, user.id);

  // Open + recently-done tasks for this lead.
  const { data: taskRows } = await supabase
    .from("tasks")
    .select("id, title, due_at, done, lead_id, assigned_to")
    .eq("lead_id", id)
    .order("done", { ascending: true })
    .order("due_at", { ascending: true, nullsFirst: false })
    .limit(50);
  const leadTasks: TaskItem[] = (taskRows ?? []).map((t) => ({
    id: t.id as string,
    title: t.title as string,
    dueAt: (t.due_at as string | null) ?? null,
    done: Boolean(t.done),
    leadId: id,
    leadName: null,
    assigneeLabel: t.assigned_to
      ? (actorName.get(t.assigned_to as string) ?? null)
      : null,
  }));

  const activity: ActivityEvent[] = (auditRows ?? []).map((r) => ({
    id: r.id as string,
    action: r.action as string,
    diff: (r.diff as Record<string, unknown> | null) ?? null,
    ts: r.ts as string,
    actorLabel: r.actor_id
      ? (actorName.get(r.actor_id as string) ?? "An admin")
      : "System / public form",
  }));

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href={backHref}
          className="text-muted-foreground hover:text-primary text-sm"
        >
          ← Back to leads
        </Link>

        {neighbors.index >= 0 && neighbors.total > 1 ? (
          <div className="flex items-center gap-2 text-xs">
            <span className="text-muted-foreground">
              {neighbors.index + 1} of {neighbors.total}
            </span>
            {neighbors.prevId ? (
              <Link
                href={neighborHref(neighbors.prevId)}
                rel="prev"
                className="border-border hover:bg-secondary inline-flex items-center gap-1 rounded-md border px-2 py-1 font-medium"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                Prev
              </Link>
            ) : (
              <span className="border-border text-muted-foreground inline-flex items-center gap-1 rounded-md border px-2 py-1 opacity-50">
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                Prev
              </span>
            )}
            {neighbors.nextId ? (
              <Link
                href={neighborHref(neighbors.nextId)}
                rel="next"
                className="border-border hover:bg-secondary inline-flex items-center gap-1 rounded-md border px-2 py-1 font-medium"
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" aria-hidden />
              </Link>
            ) : (
              <span className="border-border text-muted-foreground inline-flex items-center gap-1 rounded-md border px-2 py-1 opacity-50">
                Next
                <ChevronRight className="h-3.5 w-3.5" aria-hidden />
              </span>
            )}
          </div>
        ) : null}
      </div>

      <div className="mt-3 flex items-baseline justify-between gap-4">
        <h1 className="font-display text-2xl font-medium tracking-tight">
          {lead.full_name}
        </h1>
        <span
          className={`rounded-md px-2 py-0.5 text-xs font-medium capitalize ${
            lead.status === "signed"
              ? "bg-success/10 text-success"
              : lead.status === "spam" || lead.status === "rejected"
                ? "bg-destructive/10 text-destructive"
                : "bg-secondary"
          }`}
        >
          {lead.status}
        </span>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-6">
          {related.length > 0 ? (
            <Card className="border-warning/40 bg-warning/5">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Copy className="text-warning h-4 w-4" aria-hidden />
                  Possible duplicate
                  {related.length > 1 ? "s" : ""} ({related.length})
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-muted-foreground mb-3 text-xs">
                  {related.length === 1
                    ? "Another lead shares"
                    : "Other leads share"}{" "}
                  this person&apos;s phone or email — likely a repeat
                  submission.
                </p>
                <ul className="divide-border divide-y">
                  {related.map((r) => {
                    const matches: string[] = [];
                    if (lead.phone && r.phone === lead.phone)
                      matches.push("phone");
                    if (lead.email && r.email === lead.email)
                      matches.push("email");
                    return (
                      <li
                        key={r.id}
                        className="flex items-center justify-between gap-3 py-2 text-sm first:pt-0 last:pb-0"
                      >
                        <Link
                          href={`/admin/leads/${r.id}`}
                          className="min-w-0"
                        >
                          <span className="hover:text-primary font-medium">
                            {r.full_name}
                          </span>
                          <span className="text-muted-foreground block text-xs">
                            {new Date(r.created_at).toLocaleDateString("en-US")}{" "}
                            · matches {matches.join(" + ")}
                          </span>
                        </Link>
                        <span className="flex flex-none items-center gap-2">
                          <span className="bg-secondary rounded-md px-2 py-0.5 text-xs font-medium capitalize">
                            {r.status}
                          </span>
                          <MergeButton
                            primaryId={lead.id}
                            duplicateId={r.id}
                            duplicateName={r.full_name}
                          />
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Contact</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 text-sm">
              {lead.phone ? (
                <ContactRow
                  icon={<Phone className="text-primary h-4 w-4" aria-hidden />}
                  value={lead.phone}
                  href={`tel:${lead.phone}`}
                />
              ) : null}
              {lead.email ? (
                <ContactRow
                  icon={<Mail className="text-primary h-4 w-4" aria-hidden />}
                  value={lead.email}
                  href={`mailto:${lead.email}`}
                />
              ) : null}
              <Pair
                label="Preferred contact"
                value={lead.preferred_contact ?? "—"}
              />
              <Pair
                label="Submitted"
                value={new Date(lead.created_at).toLocaleString("en-US")}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Case</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 text-sm">
              <CaseControl
                leadId={lead.id as string}
                current={{
                  practice_area_id: (lead.practice_area_id as string | null) ?? null,
                  county_id: (lead.county_id as string | null) ?? null,
                  city_id: (lead.city_id as string | null) ?? null,
                  incident_date: (lead.incident_date as string | null) ?? null,
                }}
                practiceAreas={(paOptions ?? []) as { id: string; name: string }[]}
                counties={(countyOptions ?? []) as { id: string; name: string }[]}
                cities={
                  (cityOptions ?? []) as {
                    id: string;
                    name: string;
                    county_id: string | null;
                  }[]
                }
              />
              <Pair
                label="Has attorney"
                value={lead.has_attorney ? "Yes" : "No"}
              />
              <div>
                <p className="text-muted-foreground text-xs font-medium tracking-[0.18em] uppercase">
                  Description
                </p>
                <p className="mt-2 whitespace-pre-line">
                  {lead.description ?? "—"}
                </p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">TCPA consent snapshot</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 text-sm">
              <Pair
                label="Consent given"
                value={lead.consent_contact ? "Yes" : "No"}
              />
              <Pair
                label="At"
                value={
                  lead.consent_ts
                    ? new Date(lead.consent_ts).toLocaleString("en-US")
                    : "—"
                }
              />
              <Pair label="From IP" value={lead.consent_ip ?? "—"} />
              <div>
                <p className="text-muted-foreground text-xs font-medium tracking-[0.18em] uppercase">
                  Text shown
                </p>
                <p className="mt-2 text-xs leading-relaxed whitespace-pre-line">
                  {lead.consent_text ?? "—"}
                </p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Attribution</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 text-sm">
              <Pair label="Channel" value={channelOf(lead)} />
              <Pair label="Landing page" value={lead.landing_url ?? "—"} />
              <Pair label="Submitted from" value={lead.source_url ?? "—"} />
              <Pair label="Referrer" value={lead.referrer ?? "—"} />
              <Pair label="UTM source" value={lead.utm_source ?? "—"} />
              <Pair label="UTM medium" value={lead.utm_medium ?? "—"} />
              <Pair label="UTM campaign" value={lead.utm_campaign ?? "—"} />
              <Pair label="gclid" value={lead.gclid ?? "—"} />
              <Pair label="User agent" value={lead.user_agent ?? "—"} />
            </CardContent>
          </Card>
        </div>

        <div className="space-y-6">
          <Card className={deadline && deadline.tone !== "ok" ? "border-destructive/40" : undefined}>
            <CardHeader>
              <CardTitle className="text-base">Deadline</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-2 text-sm">
              {deadline ? (
                <>
                  <DeadlineBadge deadline={deadline} className="w-fit text-sm" />
                  <p className="text-muted-foreground text-xs">
                    {limitationRule.label} · {limitationRule.authority}. Estimate
                    from the incident date; tolling, minors and discovery rules
                    change it. The attorney confirms the operative date.
                  </p>
                </>
              ) : (
                <p className="text-muted-foreground text-xs">
                  Set the incident date in the Case card to estimate the
                  statute of limitations and get a reminder task 60 days before.
                </p>
              )}
            </CardContent>
          </Card>

          <IntakePrepCard pickedArea={paSlug} prep={prep} intake={intake} />

          {sortView ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Sorting (staff only)</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-2 text-sm">
                <p>
                  {sortView.sort.class === "spam"
                    ? "Filed as spam or a test. No confirmation was sent. If that is wrong, set the status back below."
                    : sortView.sort.class === "important"
                      ? sortView.pending
                        ? "Important: its reply waits for an owner or a staff member."
                        : "Important."
                      : "Simple: nothing was flagged."}{" "}
                  <span className="text-muted-foreground text-xs">
                    (decided by {sortView.sort.source === "model" ? "the AI check" : "the sorting rules"})
                  </span>
                </p>
                {sortView.sort.reasons.length > 0 ? (
                  <ul className="list-disc pl-5">
                    {sortView.sort.reasons.map((r) => (
                      <li key={r}>{REASON_LABELS[r]}</li>
                    ))}
                  </ul>
                ) : null}
                {sortView.pending ? (
                  <p>
                    <Link href="/admin/leads/approvals" className="underline">
                      Open the Needs approval list
                    </Link>
                  </p>
                ) : null}
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Intake checklist</CardTitle>
            </CardHeader>
            <CardContent>
              <IntakeControl leadId={lead.id as string} current={intake} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Communications</CardTitle>
            </CardHeader>
            <CardContent>
              <LeadMessages
                leadId={lead.id}
                fullName={lead.full_name}
                hasPhone={Boolean(lead.phone)}
                hasEmail={Boolean(lead.email)}
                messages={messages}
                templates={templates}
                draft={draft}
                noDraft={noDraft}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Status</CardTitle>
            </CardHeader>
            <CardContent>
              <StatusControl
                leadId={lead.id}
                currentStatus={lead.status}
                currentReason={lead.rejection_reason}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Assigned to</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              <p className="text-muted-foreground text-xs">
                {assignedLabel
                  ? `Currently ${assignedLabel}.`
                  : "Unassigned. Pick an admin to take ownership."}
              </p>
              <AssignControl
                leadId={lead.id}
                current={lead.assigned_to ?? null}
                admins={admins}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Follow-up</CardTitle>
            </CardHeader>
            <CardContent>
              <FollowUpControl
                leadId={lead.id}
                current={lead.follow_up_at ?? null}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Tasks</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <AddTaskForm leadId={lead.id} />
              <TaskList
                tasks={leadTasks}
                showLead={false}
                emptyText="No tasks for this lead yet."
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Tags</CardTitle>
            </CardHeader>
            <CardContent>
              <TagsControl
                leadId={lead.id}
                initial={
                  Array.isArray(lead.tags) ? (lead.tags as string[]) : []
                }
                suggestions={tagVocabulary}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Conflict check</CardTitle>
            </CardHeader>
            <CardContent>
              <ConflictCheckButton
                leadId={lead.id}
                lastCheckedAt={lead.conflict_checked_at}
                lastClear={lead.conflict_clear}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Notes</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <QuickLog leadId={lead.id} />
              <NoteCompose leadId={lead.id} />
              {notes && notes.length > 0 ? (
                <ul className="space-y-3">
                  {notes.map((n) => (
                    <NoteItem
                      key={n.id}
                      leadId={lead.id}
                      note={{
                        id: n.id,
                        body: n.body,
                        createdAt: n.created_at,
                        updatedAt: n.updated_at ?? null,
                        isPinned: n.is_pinned ?? false,
                        canModify:
                          n.author_id === user.id || profile.role === "owner",
                      }}
                    />
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground text-sm">
                  No notes yet — write the first one above.
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Activity</CardTitle>
            </CardHeader>
            <CardContent>
              <LeadActivity events={activity} />
            </CardContent>
          </Card>

          {profile.role === "owner" ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Personal data</CardTitle>
              </CardHeader>
              <CardContent>
                <PrivacyControl leadId={lead.id} />
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ContactRow({
  icon,
  value,
  href,
}: {
  icon: React.ReactNode;
  value: string;
  href: string;
}) {
  return (
    <a
      href={href}
      className="text-foreground hover:text-primary flex items-center gap-2"
    >
      <span>{icon}</span>
      <span>{value}</span>
    </a>
  );
}

function Pair({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="grid grid-cols-[140px_1fr] items-baseline gap-2">
      <span className="text-muted-foreground text-xs font-medium tracking-[0.18em] uppercase">
        {label}
      </span>
      <span className="text-foreground">{value}</span>
    </div>
  );
}
