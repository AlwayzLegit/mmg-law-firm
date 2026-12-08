"use client";

import * as React from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CONFIRM_WORD } from "@/lib/leads/anonymize";

import { deleteLeadPersonalData } from "./privacy-actions";

/**
 * Audit MMG-M19: the owner's "delete personal data" control, for a person who
 * asks the firm to delete what it holds on them. Rendered for owners only; the
 * action checks the role again.
 */
export default function PrivacyControl({ leadId }: { leadId: string }) {
  const [confirm, setConfirm] = React.useState("");
  const [pending, startTransition] = React.useTransition();
  const inputId = React.useId();
  const helpId = `${inputId}-help`;

  function onDelete(e: React.FormEvent) {
    e.preventDefault();
    const fd = new FormData();
    fd.set("leadId", leadId);
    fd.set("confirm", confirm);
    startTransition(async () => {
      const res = await deleteLeadPersonalData(fd);
      if (res.ok) {
        toast.success("Personal data deleted.");
        setConfirm("");
      } else {
        toast.error(res.error);
      }
    });
  }

  return (
    <form onSubmit={onDelete} className="space-y-3">
      <p id={helpId} className="text-muted-foreground text-xs">
        Blanks the name, phone, email, description, IP and browser details on
        this lead and any duplicate merged into it, its notes, messages, task
        titles and draft reply. Status and dates stay for the counts. This
        cannot be undone. Backups and emails already sent are not reached.
      </p>
      <div className="space-y-1">
        <Label htmlFor={inputId}>Type {CONFIRM_WORD} to confirm</Label>
        <Input
          id={inputId}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          autoComplete="off"
          aria-describedby={helpId}
        />
      </div>
      <Button
        type="submit"
        variant="destructive"
        size="sm"
        disabled={pending || confirm !== CONFIRM_WORD}
      >
        {pending ? "Deleting..." : "Delete personal data"}
      </Button>
    </form>
  );
}
