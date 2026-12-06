"use client";

import * as React from "react";
import { toast } from "sonner";
import { Mail, MessageSquare, Send, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  type MessageTemplate,
  fillTemplate,
} from "@/lib/data/message-templates";
import { FIRM } from "@/lib/constants";

import { dismissDraft, applyDraft } from "./draft-actions";
import { sendLeadMessage } from "./message-actions";

export type LeadMessage = {
  id: string;
  channel: "sms" | "email";
  direction: "outbound" | "inbound";
  subject: string | null;
  body: string;
  status: string;
  error: string | null;
  createdAt: string;
  authorLabel: string | null;
};

type Props = {
  leadId: string;
  fullName: string | null;
  hasPhone: boolean;
  hasEmail: boolean;
  messages: LeadMessage[];
  templates: MessageTemplate[];
  /** The unused reply draft written by the intake assistant (OPS-379), or null. */
  draft?: { body: string; createdAt: string } | null;
};

export default function LeadMessages({
  leadId,
  fullName,
  hasPhone,
  hasEmail,
  messages,
  templates: allTemplates,
  draft = null,
}: Props) {
  // Default to whichever channel the lead can actually receive.
  const [channel, setChannel] = React.useState<"sms" | "email">(
    hasPhone ? "sms" : "email",
  );
  const [subject, setSubject] = React.useState("");
  const [body, setBody] = React.useState("");
  const [pending, startTransition] = React.useTransition();
  const [draftOpen, setDraftOpen] = React.useState(Boolean(draft));

  const templates = allTemplates.filter((t) => t.channel === channel);
  const channelDisabled = channel === "sms" ? !hasPhone : !hasEmail;

  function applyTemplate(id: string) {
    const t = allTemplates.find((x) => x.id === id);
    if (!t) return;
    setBody(fillTemplate(t.body, fullName));
    if (t.channel === "email" && t.subject) {
      setSubject(fillTemplate(t.subject, fullName));
    }
  }

  // OPS-379: "Use draft" fills the compose box like a template does. The attorney edits it and
  // presses the existing Send; nothing is sent from here. Dismiss only retires the stored draft.
  function onDraft(kind: "use" | "dismiss") {
    if (!draft) return;
    const fd = new FormData();
    fd.set("leadId", leadId);
    if (kind === "use") setBody(draft.body);
    setDraftOpen(false);
    startTransition(async () => {
      const res =
        kind === "use" ? await applyDraft(fd) : await dismissDraft(fd);
      if (!res.ok) toast.error(res.error);
    });
  }

  function onSend(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    startTransition(async () => {
      const res = await sendLeadMessage(fd);
      if (res.ok) {
        toast.success(channel === "sms" ? "Text sent." : "Email sent.");
        setBody("");
        setSubject("");
      } else {
        toast.error(res.error);
      }
    });
  }

  return (
    <div className="space-y-4">
      {/* Channel toggle */}
      <div className="bg-secondary flex gap-1 rounded-lg p-1">
        {(["sms", "email"] as const).map((c) => {
          const Icon = c === "sms" ? MessageSquare : Mail;
          const able = c === "sms" ? hasPhone : hasEmail;
          return (
            <button
              key={c}
              type="button"
              onClick={() => setChannel(c)}
              disabled={!able}
              className={cn(
                "flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium capitalize transition-colors",
                channel === c
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
                !able && "cursor-not-allowed opacity-40",
              )}
            >
              <Icon className="h-4 w-4" aria-hidden />
              {c === "sms" ? "Text" : "Email"}
            </button>
          );
        })}
      </div>

      {draft && draftOpen ? (
        <section
          aria-label="Draft reply"
          className="border-border bg-secondary/50 space-y-2 rounded-lg border p-3"
        >
          <p className="flex items-center gap-1.5 text-xs font-semibold">
            <Sparkles className="h-3.5 w-3.5" aria-hidden />
            Draft reply (written by the intake assistant, read before sending)
          </p>
          <p className="text-sm whitespace-pre-line">{draft.body}</p>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => onDraft("use")}
              disabled={pending}
            >
              Use draft
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onDraft("dismiss")}
              disabled={pending}
            >
              Dismiss
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">
            Nothing is sent until you press Send below.
          </p>
        </section>
      ) : null}

      <form onSubmit={onSend} className="space-y-3">
        <input type="hidden" name="leadId" value={leadId} />
        <input type="hidden" name="channel" value={channel} />

        {/* Template picker */}
        {templates.length > 0 ? (
          <select
            aria-label="Insert a template"
            defaultValue=""
            onChange={(e) => {
              if (e.currentTarget.value) applyTemplate(e.currentTarget.value);
              e.currentTarget.value = "";
            }}
            className="border-input text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/40 h-9 w-full rounded-lg border bg-transparent px-3 text-sm transition-colors outline-none focus-visible:ring-3"
          >
            <option value="">Insert a template…</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        ) : null}

        {channel === "email" ? (
          <Input
            name="subject"
            value={subject}
            onChange={(e) => setSubject(e.currentTarget.value)}
            placeholder="Subject"
            maxLength={200}
          />
        ) : null}

        <Textarea
          name="body"
          value={body}
          onChange={(e) => setBody(e.currentTarget.value)}
          rows={channel === "email" ? 6 : 3}
          maxLength={2000}
          placeholder={
            channel === "sms"
              ? "Type a text message…"
              : "Write an email to this lead…"
          }
          required
        />

        <div className="flex items-center justify-between gap-2">
          <p className="text-muted-foreground text-xs">
            {channelDisabled
              ? `No ${channel === "sms" ? "phone number" : "email"} on file.`
              : channel === "sms"
                ? `${body.length}/2000 · standard rates apply`
                : `${body.length}/2000`}
          </p>
          <Button
            type="submit"
            size="sm"
            disabled={pending || channelDisabled || body.trim().length === 0}
          >
            <Send className="h-4 w-4" aria-hidden />
            {pending
              ? "Sending…"
              : channel === "sms"
                ? "Send text"
                : "Send email"}
          </Button>
        </div>
      </form>

      {/* Thread */}
      {messages.length > 0 ? (
        <ul className="border-border space-y-3 border-t pt-4">
          {messages.map((m) => (
            <MessageBubble key={m.id} message={m} />
          ))}
        </ul>
      ) : (
        <p className="border-border text-muted-foreground border-t pt-4 text-sm">
          No messages yet. Texts and emails you send appear here, along with any
          replies.
        </p>
      )}
    </div>
  );
}

function StatusTag({ status }: { status: string }) {
  if (status === "failed") {
    return <span className="text-destructive font-medium"> · failed</span>;
  }
  if (status === "opened") {
    return <span className="font-medium"> · opened</span>;
  }
  if (status === "delivered") {
    return <span> · delivered</span>;
  }
  if (status === "sent" || status === "queued") {
    return <span> · sent</span>;
  }
  return null;
}

function MessageBubble({ message: m }: { message: LeadMessage }) {
  const outbound = m.direction === "outbound";
  const Icon = m.channel === "sms" ? MessageSquare : Mail;
  return (
    <li className={cn("flex", outbound ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm",
          outbound
            ? "bg-primary text-primary-foreground"
            : "bg-secondary text-foreground",
        )}
      >
        {m.subject ? (
          <p
            className={cn(
              "mb-1 text-xs font-semibold",
              outbound ? "text-primary-foreground/90" : "text-foreground",
            )}
          >
            {m.subject}
          </p>
        ) : null}
        <p className="whitespace-pre-line">{m.body}</p>
        <p
          className={cn(
            "mt-1.5 flex items-center gap-1 text-[11px]",
            outbound ? "text-primary-foreground/70" : "text-muted-foreground",
          )}
        >
          <Icon className="h-3 w-3" aria-hidden />
          {outbound ? (m.authorLabel ?? "Sent") : "Reply"}
          {" · "}
          {new Date(m.createdAt).toLocaleString("en-US", {
            timeZone: FIRM.timeZone,
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
          {outbound ? <StatusTag status={m.status} /> : null}
        </p>
      </div>
    </li>
  );
}
