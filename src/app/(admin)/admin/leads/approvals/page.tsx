import { Card, CardContent } from "@/components/ui/card";
import { requireAdmin } from "@/lib/auth/require-admin";
import { openDraftWith, realDraftBucket } from "@/lib/leads/drafts";
import { noDraftWhy } from "@/lib/leads/no-draft";
import { canApprove, listPending, reasonWords } from "@/lib/leads/replies/approvals";
import { repliesDb, replyFlags } from "@/lib/leads/replies/runtime";
import { first } from "@/lib/leads/replies/store";
import { ageMinutes, formatAge } from "@/lib/leads/sla";

import ApprovalCard, { type ApprovalItem } from "./approval-card";

export const dynamic = "force-dynamic";

export const metadata = { title: "Needs approval" };

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <Card className="mt-6">
      <CardContent className="text-muted-foreground py-8 text-sm">{children}</CardContent>
    </Card>
  );
}

/**
 * The Needs approval view (docs/lead-replies.md): every enquiry sorting flagged as important,
 * with why, and its reply draft. Nothing here is sent until an owner or a staff member presses
 * Approve and send, or edits the text and sends that.
 */
export default async function ApprovalsPage() {
  const { profile } = await requireAdmin();
  const flags = await replyFlags();
  const db = flags.approvalQueue ? await repliesDb() : null;

  let items: ApprovalItem[] = [];
  let failed = false;
  if (db) {
    try {
      const pending = await listPending(db);
      const bucket = await realDraftBucket();
      items = await Promise.all(
        pending.map(async (p) => {
          const [draft, lead] = await Promise.all([
            openDraftWith(bucket, p.leadId),
            first<{ email: string | null; created_at: string }>(
              db,
              "SELECT email, created_at FROM leads WHERE id = ?",
              p.leadId,
            ),
          ]);
          return {
            leadId: p.leadId,
            fullName: p.fullName,
            reasons: reasonWords(p.reasons),
            flaggedBy: p.source === "model" ? "the AI check" : "the sorting rules",
            waiting: formatAge(ageMinutes(p.waitingSince)),
            hasEmail: Boolean(lead?.email),
            draft: draft?.body ?? null,
            noDraft: draft || !lead ? null : await noDraftWhy(p.leadId, lead.created_at),
          };
        }),
      );
    } catch {
      failed = true;
    }
  }

  return (
    <div>
      <h1 className="font-display text-2xl font-medium tracking-tight">Needs approval</h1>
      <p className="text-muted-foreground mt-1 text-sm">
        Enquiries flagged as important. Their replies wait here until an owner or a staff member
        approves, edits or drops them.
      </p>

      {!flags.approvalQueue ? (
        <Notice>The approval queue is switched off on this site.</Notice>
      ) : !db || failed ? (
        <Notice>The approval queue could not be read. Try again in a moment.</Notice>
      ) : items.length === 0 ? (
        <Notice>Nothing is waiting for approval.</Notice>
      ) : (
        <div className="mt-6 grid gap-4">
          {items.map((item) => (
            <ApprovalCard key={item.leadId} item={item} canDecide={canApprove(profile.role)} />
          ))}
        </div>
      )}
    </div>
  );
}
