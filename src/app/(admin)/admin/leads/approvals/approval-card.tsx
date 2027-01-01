"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

import { approveAndSend, dropApproval, sendEdited, type ApprovalActionResult } from "./actions";

export type ApprovalItem = {
  leadId: string;
  fullName: string;
  /** Why it was flagged, as plain phrases. */
  reasons: string[];
  /** "the sorting rules" or "the AI check". */
  flaggedBy: string;
  waiting: string;
  hasEmail: boolean;
  /** The stored reply draft, or null when none was written. */
  draft: string | null;
  /** Why there is no draft, in one sentence, when that is known. */
  noDraft: string | null;
};

const MAX_CHARS = 2000;

export default function ApprovalCard({
  item,
  canDecide,
}: {
  item: ApprovalItem;
  /** False for an intake account: the card is read only. */
  canDecide: boolean;
}) {
  const [editing, setEditing] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  const [text, setText] = React.useState(item.draft ?? "");
  const [pending, startTransition] = React.useTransition();

  function run(action: (f: FormData) => Promise<ApprovalActionResult>, done: string, body?: string) {
    const form = new FormData();
    form.set("leadId", item.leadId);
    if (body !== undefined) form.set("body", body);
    startTransition(async () => {
      const result = await action(form);
      if (result.ok) toast.success(done);
      else toast.error(result.error);
      setConfirming(false);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-baseline justify-between gap-2 text-base">
          <Link href={`/admin/leads/${item.leadId}`} className="underline-offset-4 hover:underline">
            {item.fullName}
          </Link>
          <span className="text-muted-foreground text-xs font-normal">Waiting {item.waiting}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4 text-sm">
        <div>
          <p className="text-muted-foreground text-xs">
            Why it needs approval (flagged by {item.flaggedBy})
          </p>
          <ul className="mt-1 list-disc pl-5">
            {item.reasons.length > 0 ? (
              item.reasons.map((r) => <li key={r}>{r}</li>)
            ) : (
              <li>Flagged, no reason stored</li>
            )}
          </ul>
        </div>

        <div>
          <p className="text-muted-foreground text-xs">Reply draft</p>
          {editing ? (
            <>
              <Textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={8}
                maxLength={MAX_CHARS}
                aria-label={`Reply to ${item.fullName}`}
                className="mt-1"
              />
              <p className="text-muted-foreground mt-1 text-xs">
                {text.trim().length} of {MAX_CHARS} characters. The firm footer and disclaimers are
                added when it is sent.
              </p>
            </>
          ) : item.draft ? (
            <p className="bg-muted/50 mt-1 rounded-md border p-3 whitespace-pre-wrap">{item.draft}</p>
          ) : (
            <p className="text-muted-foreground mt-1">
              {item.noDraft ?? "No draft was written for this enquiry."} Use Edit to write the reply, or open the
              enquiry to call instead.
            </p>
          )}
        </div>

        {!item.hasEmail ? (
          <p className="text-muted-foreground">
            This enquiry has no email address, so a reply cannot be sent from here. Open the
            enquiry to call or text, then Drop this item.
          </p>
        ) : null}

        {canDecide ? (
          <div className="flex flex-wrap items-center gap-2">
            {editing ? (
              <>
                <Button
                  type="button"
                  disabled={pending || !item.hasEmail || text.trim().length < 1}
                  onClick={() => run(sendEdited, "Reply sent", text)}
                >
                  Send this text
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    setEditing(false);
                    setText(item.draft ?? "");
                  }}
                >
                  Cancel
                </Button>
              </>
            ) : confirming ? (
              <>
                <span>Send this draft to the person by email?</span>
                <Button
                  type="button"
                  disabled={pending}
                  onClick={() => run(approveAndSend, "Reply sent")}
                >
                  Yes, send it
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => setConfirming(false)}
                >
                  Not yet
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  disabled={pending || !item.draft || !item.hasEmail}
                  onClick={() => setConfirming(true)}
                >
                  Approve and send
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending || !item.hasEmail}
                  onClick={() => setEditing(true)}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => run(dropApproval, "Dropped, nothing was sent")}
                >
                  Drop
                </Button>
              </>
            )}
          </div>
        ) : (
          <p className="text-muted-foreground">
            Only an owner or a staff member can approve, edit or drop this reply.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
