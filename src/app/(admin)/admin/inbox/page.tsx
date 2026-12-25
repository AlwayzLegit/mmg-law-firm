import Link from "next/link";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { requireAdmin } from "@/lib/auth/require-admin";
import { canApprove } from "@/lib/leads/replies/approvals";
import {
  HELD_REASON_LABELS,
  listHeld,
  listInbox,
  type HeldMail,
  type InboxRow,
} from "@/lib/leads/replies/inbound";
import { repliesDb, replyFlags } from "@/lib/leads/replies/runtime";
import { ageMinutes, formatAge } from "@/lib/leads/sla";

import HeldActions from "./held-actions";

export const dynamic = "force-dynamic";

export const metadata = { title: "Inbox" };

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <Card className="mt-6">
      <CardContent className="text-muted-foreground py-8 text-sm">{children}</CardContent>
    </Card>
  );
}

/**
 * The Inbox (docs/lead-replies.md): enquiries with email replies, unread first, and the holding
 * list of mail that was not put on any enquiry (an unknown address, a different or unverified
 * sender). Opening an enquiry marks its replies read.
 */
export default async function InboxPage() {
  const { profile } = await requireAdmin();
  const flags = await replyFlags();
  const db = flags.inbox ? await repliesDb() : null;

  let threads: InboxRow[] = [];
  let held: HeldMail[] = [];
  let failed = false;
  if (db) {
    try {
      [threads, held] = await Promise.all([listInbox(db), listHeld(db)]);
    } catch {
      failed = true;
    }
  }
  const unread = threads.reduce((n, t) => n + t.unread, 0);

  return (
    <div>
      <h1 className="font-display text-2xl font-medium tracking-tight">Inbox</h1>
      <p className="text-muted-foreground mt-1 text-sm">
        Email replies from enquirers. {unread > 0 ? `${unread} unread.` : "Nothing unread."}
      </p>

      {!flags.inbox ? (
        <Notice>The inbox is switched off on this site.</Notice>
      ) : !db || failed ? (
        <Notice>The inbox could not be read. Try again in a moment.</Notice>
      ) : (
        <div className="mt-6 grid gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Replies</CardTitle>
            </CardHeader>
            <CardContent>
              {threads.length === 0 ? (
                <p className="text-muted-foreground text-sm">No replies yet.</p>
              ) : (
                <ul className="divide-border divide-y text-sm">
                  {threads.map((t) => (
                    <li key={t.leadId}>
                      <Link
                        href={`/admin/leads/${t.leadId}`}
                        className="hover:bg-muted/50 flex flex-wrap items-center justify-between gap-2 px-1 py-3"
                      >
                        <span className={t.unread > 0 ? "font-semibold" : undefined}>
                          {t.fullName}
                          {t.lastSubject ? (
                            <span className="text-muted-foreground font-normal">
                              {" "}
                              · {t.lastSubject}
                            </span>
                          ) : null}
                        </span>
                        <span className="flex items-center gap-3">
                          {t.unread > 0 ? (
                            <span className="bg-primary text-primary-foreground rounded-full px-2 py-0.5 text-xs font-semibold">
                              {t.unread} unread
                            </span>
                          ) : null}
                          <span className="text-muted-foreground text-xs">
                            {formatAge(ageMinutes(t.lastInboundAt))} ago
                          </span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Holding list{held.length > 0 ? ` (${held.length})` : ""}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-muted-foreground text-sm">
                Mail that was not put on any enquiry. Treat it with care: the sender may not be
                who the message says. Do not open links in it.
              </p>
              {held.length === 0 ? (
                <p className="text-muted-foreground mt-3 text-sm">Nothing is held.</p>
              ) : (
                <ul className="mt-3 grid gap-4 text-sm">
                  {held.map((h) => (
                    <li key={h.id} className="rounded-md border p-3">
                      <p className="font-medium">{HELD_REASON_LABELS[h.reason] ?? "Held"}</p>
                      <p className="text-muted-foreground mt-1 text-xs">
                        From {h.from} · {formatAge(ageMinutes(h.receivedAt))} ago
                        {h.leadId ? (
                          <>
                            {" "}
                            ·{" "}
                            <Link href={`/admin/leads/${h.leadId}`} className="underline">
                              the enquiry its address names
                            </Link>
                          </>
                        ) : null}
                      </p>
                      {h.subject ? <p className="mt-2">Subject: {h.subject}</p> : null}
                      <p className="bg-muted/50 mt-2 max-h-48 overflow-y-auto rounded-md p-2 whitespace-pre-wrap">
                        {h.body.slice(0, 2000)}
                      </p>
                      {canApprove(profile.role) ? (
                        <div className="mt-3">
                          <HeldActions id={h.id} canAttach={Boolean(h.leadId)} />
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
