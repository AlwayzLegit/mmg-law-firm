"use client";

import * as React from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

import {
  saveApproverEmails,
  saveClientFrom,
  type ReplySettingsResult,
} from "./lead-replies-actions";

export type LeadRepliesView = {
  isOwner: boolean;
  approvalQueueOn: boolean;
  clientSenderOn: boolean;
  approverEmails: string[];
  fromName: string;
  fromEmail: string;
  /** What goes out when the two fields are empty. */
  defaultFrom: string;
  mailDomain: string;
};

/**
 * Settings for the automatic lead replies (docs/lead-replies.md): who is emailed when a reply
 * waits for approval, and the From line of mail a person outside the firm reads. Owners edit;
 * everyone else reads.
 */
export default function LeadRepliesCard({ view }: { view: LeadRepliesView }) {
  const [emails, setEmails] = React.useState(view.approverEmails.join("\n"));
  const [name, setName] = React.useState(view.fromName);
  const [email, setEmail] = React.useState(view.fromEmail);
  const [pending, startTransition] = React.useTransition();

  function run(action: (f: FormData) => Promise<ReplySettingsResult>, form: FormData) {
    startTransition(async () => {
      const result = await action(form);
      if (result.ok) toast.success("Saved.");
      else toast.error(result.error);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Lead replies</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-6 text-sm">
        <div className="grid gap-2">
          <label htmlFor="approver-emails" className="font-medium">
            Who is emailed when a reply needs approval
          </label>
          <p className="text-muted-foreground text-xs">
            One address per line. Empty means nobody is emailed; the Needs approval list still
            fills. {view.approvalQueueOn ? "" : "The approval queue is switched off on this site."}
          </p>
          <Textarea
            id="approver-emails"
            rows={3}
            value={emails}
            onChange={(e) => setEmails(e.target.value)}
            disabled={!view.isOwner || pending}
            placeholder="name@example.com"
          />
          {view.isOwner ? (
            <div>
              <Button
                type="button"
                size="sm"
                disabled={pending}
                onClick={() => {
                  const form = new FormData();
                  form.set("emails", emails);
                  run(saveApproverEmails, form);
                }}
              >
                Save approvers
              </Button>
            </div>
          ) : null}
        </div>

        <div className="grid gap-2">
          <p className="font-medium">From line of mail to enquirers</p>
          <p className="text-muted-foreground text-xs">
            Used for replies and the automatic confirmation. Sign-in links and staff alerts are
            not changed by it. Leave both empty to use {view.defaultFrom}.{" "}
            {view.clientSenderOn ? "" : "This setting is switched off on this site."}
          </p>
          <label htmlFor="from-name" className="text-muted-foreground text-xs">
            Name
          </label>
          <Input
            id="from-name"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            disabled={!view.isOwner || pending}
          />
          <label htmlFor="from-email" className="text-muted-foreground text-xs">
            Address (must end in @{view.mailDomain})
          </label>
          <Input
            id="from-email"
            type="email"
            value={email}
            maxLength={200}
            onChange={(e) => setEmail(e.target.value)}
            disabled={!view.isOwner || pending}
          />
          {view.isOwner ? (
            <div>
              <Button
                type="button"
                size="sm"
                disabled={pending}
                onClick={() => {
                  const form = new FormData();
                  form.set("name", name);
                  form.set("email", email);
                  run(saveClientFrom, form);
                }}
              >
                Save From line
              </Button>
            </div>
          ) : (
            <p className="text-muted-foreground text-xs">Only an owner can change these.</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
