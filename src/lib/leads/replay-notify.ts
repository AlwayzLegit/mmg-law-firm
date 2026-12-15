import "server-only";

import { isUnverifiedHold } from "@/lib/cloudflare/lead-hold";
import { FIRM, FIRM_FULL_ADDRESS } from "@/lib/constants";
import { sendEmail } from "@/lib/email/resend";
import { env } from "@/lib/env";
import { LOCALE_LEAD_TAG, LOCALE_NAMES } from "@/lib/i18n/config";
import { escapeHtml } from "@/lib/leads/intake";
import type { InsertedLead, ReplayDb } from "@/lib/leads/replay-held";
import { sendSms } from "@/lib/sms/twilio";
import { siteUrl } from "@/lib/seo/canonical";
import { leadNote } from "@/lib/push/notes";
import { notifyDesk } from "@/lib/push/site";

/**
 * The usual new-lead email and text for leads the replay stored (OPS-399), plus
 * the audit_log row. It never throws and logs only fixed words and the lead id
 * (as /api/leads does), never a lead field.
 */

function pacific(receivedAt: string): string {
  return new Date(receivedAt).toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function renderReplayEmail(lead: InsertedLead): {
  subject: string;
  html: string;
} {
  const d = lead.data;
  const localeTag = d.locale ? LOCALE_LEAD_TAG[d.locale] : null;
  const when = pacific(lead.receivedAt);
  const adminUrl = `${siteUrl()}/admin/leads/${lead.id}`;
  const subject = `New lead (held, received ${when}): ${d.full_name}`;
  const captcha =
    isUnverifiedHold(lead.reason)
      ? `<p style="font-family: ui-sans-serif, sans-serif; font-size: 13px; color:#a00;">The CAPTCHA could not be checked for this enquiry.</p>`
      : "";
  const html = `
        <h2 style="font-family: ui-sans-serif, sans-serif; margin: 0 0 12px;">New consultation request</h2>
        <p style="font-family: ui-sans-serif, sans-serif; font-size: 13px; color:#555;">Held while the database was down; received at ${escapeHtml(when)} Pacific.</p>
        ${captcha}
        <table style="font-family: ui-sans-serif, sans-serif; font-size: 14px; border-collapse: collapse;">
          <tr><td style="padding:4px 12px 4px 0; color:#666;">Name</td><td>${escapeHtml(d.full_name)}</td></tr>
          <tr><td style="padding:4px 12px 4px 0; color:#666;">Phone</td><td><a href="tel:${escapeHtml(d.phone)}">${escapeHtml(d.phone)}</a></td></tr>
          ${d.email ? `<tr><td style="padding:4px 12px 4px 0; color:#666;">Email</td><td><a href="mailto:${escapeHtml(d.email)}">${escapeHtml(d.email)}</a></td></tr>` : ""}
          ${d.locale && localeTag ? `<tr><td style="padding:4px 12px 4px 0; color:#666;">Language</td><td>${escapeHtml(LOCALE_NAMES[d.locale].label)}</td></tr>` : ""}
          ${d.practice_area ? `<tr><td style="padding:4px 12px 4px 0; color:#666;">Matter</td><td>${escapeHtml(d.practice_area)}</td></tr>` : ""}
          ${d.city_slug ? `<tr><td style="padding:4px 12px 4px 0; color:#666;">City</td><td>${escapeHtml(d.city_slug)}</td></tr>` : ""}
          ${d.incident_date ? `<tr><td style="padding:4px 12px 4px 0; color:#666;">Incident</td><td>${escapeHtml(d.incident_date)}</td></tr>` : ""}
          ${d.description ? `<tr><td style="padding:4px 12px 4px 0; color:#666; vertical-align: top;">Notes</td><td>${escapeHtml(d.description).replace(/\n/g, "<br>")}</td></tr>` : ""}
        </table>
        <p style="font-family: ui-sans-serif, sans-serif; font-size: 14px; margin-top: 16px;"><a href="${adminUrl}">Open in admin →</a></p>
        <hr style="margin: 24px 0; border: none; border-top: 1px solid #eee;" />
        <p style="font-family: ui-sans-serif, sans-serif; font-size: 12px; color: #888;">
          Sent by ${FIRM.legalName} intake system. ${FIRM_FULL_ADDRESS}.
        </p>
      `;
  return { subject, html };
}

/** Audit row for each stored lead, then the email and text for each that is not spam. */
export async function notifyReplayed(
  db: ReplayDb,
  inserted: InsertedLead[],
): Promise<void> {
  for (const lead of inserted) {
    try {
      const { error } = await db.from("audit_log").insert({
        entity: "leads",
        entity_id: lead.id,
        action: "create_replayed",
        ip: lead.ip,
      });
      if (error) console.warn("[replay-held] audit error");
    } catch {
      console.warn("[replay-held] audit threw");
    }

    if (lead.isSpam) continue;
    // OPS-495: a held enquiry that is now stored reaches the desk's phones like any new lead.
    await notifyDesk(
      leadNote({
        id: lead.id,
        practiceArea: lead.data.practice_area ?? null,
        city: lead.data.city_slug ?? null,
        drafted: false,
        receivedAt: lead.receivedAt,
      }),
    );

    const to = env.LEAD_NOTIFY_EMAIL;
    if (!to) continue;
    const { subject, html } = renderReplayEmail(lead);
    const smsBody = `New lead (held): ${lead.data.full_name} — ${lead.data.phone}`;
    const [email, sms] = await Promise.allSettled([
      sendEmail({ to, subject, html, replyTo: lead.data.email ?? undefined }),
      sendSms({ to: FIRM.phoneTel, body: smsBody }),
    ]);
    if (email.status === "rejected" || !email.value.ok) {
      console.error(`[replay-held] email notify failed for lead=${lead.id}`);
    }
    if (
      sms.status === "rejected" ||
      (!sms.value.ok && sms.value.reason !== "twilio-unconfigured")
    ) {
      console.error(`[replay-held] sms notify failed for lead=${lead.id}`);
    }
  }
}
