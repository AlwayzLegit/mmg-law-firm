import "server-only";

import { revalidatePath } from "next/cache";

import { runAfterResponse } from "@/lib/after-response";
import { markFirstReply } from "@/lib/leads/pointer";
import { getServerSupabase } from "@/lib/supabase/server";
import { logAudit } from "@/lib/audit";
import { sendSms } from "@/lib/sms/twilio";
import { sendEmail } from "@/lib/email/resend";
import { FIRM, FIRM_FULL_ADDRESS, DISCLAIMERS } from "@/lib/constants";

export type DeliverResult = { ok: true } | { ok: false; error: string };

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Wrap an admin's plain-text email body in a minimal HTML shell with the
 *  firm signature footer + the CRPC advertising/general disclaimers. */
function renderEmailHtml(body: string): string {
  const safe = escapeHtml(body).replace(/\n/g, "<br/>");
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1a1a2e">
${safe}
</div>
<hr style="border:none;border-top:1px solid #e5e5ea;margin:24px 0"/>
<p style="font-size:12px;line-height:1.5;color:#6b7280">
${escapeHtml(FIRM.legalName)} · ${escapeHtml(FIRM_FULL_ADDRESS)} · ${escapeHtml(FIRM.phone)}<br/>
${escapeHtml(DISCLAIMERS.advertising)} ${escapeHtml(DISCLAIMERS.general)}
</p>`;
}

/**
 * Sends an SMS or email to a lead and logs it to the lead's message thread. The one path behind
 * the compose Send and the reply-draft card (OPS-496), so both go through the same lead lookup,
 * consent guard, lead_messages row, audit entry and first-reply mark. It trusts its caller to have
 * checked the admin session: never call it from a client component or expose it as an action.
 *
 * Every attempt is recorded, failures included (status='failed'), so the thread is a complete
 * communication history. PII (the message body) is never written to server logs; only provider
 * error codes are.
 */
export async function deliverLeadMessage(input: {
  userId: string;
  leadId: string;
  channel: "sms" | "email";
  subject?: string;
  body: string;
}): Promise<DeliverResult> {
  const { userId, leadId, channel, subject, body } = input;

  const supabase = await getServerSupabase();
  const { data: lead, error: leadErr } = await supabase
    .from("leads")
    .select("id, full_name, phone, email, status, consent_contact")
    .eq("id", leadId)
    .maybeSingle();
  if (leadErr || !lead) {
    return { ok: false, error: leadErr?.message ?? "Lead not found" };
  }

  let status: "sent" | "failed" = "sent";
  let providerId: string | null = null;
  let sendError: string | null = null;

  if (channel === "sms") {
    if (!lead.phone) {
      return { ok: false, error: "This lead has no phone number on file." };
    }
    if (lead.consent_contact !== true) {
      return {
        ok: false,
        error: "This lead did not agree to texts. Call or email instead.",
      };
    }
    const r = await sendSms({ to: lead.phone, body });
    if (!r.ok) {
      status = "failed";
      sendError = r.reason ?? "SMS failed to send.";
    } else if (r.reason === "twilio-unconfigured") {
      status = "failed";
      sendError =
        "SMS isn't configured yet — add the Twilio 10DLC number and credentials to send texts.";
    } else {
      providerId = r.sid ?? null;
    }
  } else {
    if (!lead.email) {
      return { ok: false, error: "This lead has no email address on file." };
    }
    const r = await sendEmail({
      to: lead.email,
      subject: subject || `Message from ${FIRM.legalName}`,
      html: renderEmailHtml(body),
      replyTo: FIRM.intakeEmail,
    });
    if (!r.ok) {
      status = "failed";
      sendError = r.error ?? "Email failed to send.";
    } else {
      providerId = r.id ?? null;
    }
  }

  // Log the attempt regardless of outcome.
  const { error: insErr } = await supabase.from("lead_messages").insert({
    lead_id: leadId,
    channel,
    direction: "outbound",
    author_id: userId,
    subject: channel === "email" ? subject || null : null,
    body,
    status,
    provider_id: providerId,
    error: sendError,
  });
  if (insErr) {
    return { ok: false, error: insErr.message };
  }

  logAudit({
    actor_id: userId,
    entity: "leads",
    entity_id: leadId,
    action: "message_sent",
    diff: { channel, status },
  });

  // OPS-372: the first message that went out to a lead still "new" is the first reply.
  if (status === "sent" && lead.status === "new") {
    runAfterResponse("leads-first-reply", () => markFirstReply(leadId));
  }

  revalidatePath(`/admin/leads/${leadId}`);

  if (status === "failed") {
    return { ok: false, error: sendError ?? "Message failed to send." };
  }
  return { ok: true };
}
