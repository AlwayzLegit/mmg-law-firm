import { NextResponse, type NextRequest } from "next/server";

import { runAfterResponse } from "@/lib/after-response";
import { leadNote } from "@/lib/push/notes";
import { notifyDesk } from "@/lib/push/site";
import { FIRM, FIRM_FULL_ADDRESS } from "@/lib/constants";
import { withDeadline } from "@/lib/deadline";
import { sendEmail } from "@/lib/email/resend";
import { sendWithRetry } from "@/lib/email/retry";
import { env } from "@/lib/env";
import { consentTextFor } from "@/lib/i18n";
import { LOCALE_LEAD_TAG, LOCALE_NAMES, type Locale } from "@/lib/i18n/config";
import { detectSpam, escapeHtml, parseClientIp } from "@/lib/leads/intake";
import { recordLastStored, recordLeadEvent } from "@/lib/leads/lead-events";
import { channelFor } from "@/lib/leads/channel";
import { draftForLead } from "@/lib/leads/drafts";
import { prepForLead } from "@/lib/leads/intake-prep-store";
import { onNewLead } from "@/lib/leads/replies/site";
import { sendPointer } from "@/lib/leads/pointer";
import { forcedInsertFailure } from "@/lib/leads/staging-switch";
import { checkRateLimit } from "@/lib/rate-limit";
import { sendSms } from "@/lib/sms/twilio";
import { siteUrl } from "@/lib/seo/canonical";
import { getServiceSupabase } from "@/lib/supabase/admin";
// MMG-9: this is the data store test (true in D1 mode with no Supabase variable), imported
// under its old local name so the open pull requests that rewrite the store block below
// still merge cleanly. Rename the local name once they have landed.
import { isDataConfigured as isSupabaseConfigured } from "@/lib/db/configured";
import { verifyTurnstile } from "@/lib/turnstile";
import { LeadSchema } from "@/lib/validation/lead";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// OPS-347: one deadline for the three lookups and the insert together, so a
// database that does not answer fails in about 5 s, not at the form's 20 s.
// The NOT STORED email has its own, longer limit.
const STORE_DEADLINE_MS = 5000;
const NOT_STORED_EMAIL_DEADLINE_MS = 8000;
// How long the phone alert waits for sorting. The model step has 12 s of its own (sorting.ts).
const SORT_WAIT_MS = 15_000;

type LeadFields = {
  full_name: string;
  phone: string;
  email?: string | null;
  practice_area?: string | null;
  city_slug?: string | null;
  incident_date?: string | null;
  description?: string | null;
};

const ROW_LABEL = "padding:4px 12px 4px 0; color:#666;";

/** The detail rows of a lead email, shared by the stored and the NOT STORED mail. */
function leadRowsHtml(
  lead: LeadFields,
  locale: Locale | null | undefined,
  localeTag: string | null,
): string {
  return `
          <tr><td style="${ROW_LABEL}">Name</td><td>${escapeHtml(lead.full_name)}</td></tr>
          <tr><td style="${ROW_LABEL}">Phone</td><td><a href="tel:${escapeHtml(lead.phone)}">${escapeHtml(lead.phone)}</a></td></tr>
          ${lead.email ? `<tr><td style="${ROW_LABEL}">Email</td><td><a href="mailto:${escapeHtml(lead.email)}">${escapeHtml(lead.email)}</a></td></tr>` : ""}
          ${locale && localeTag ? `<tr><td style="${ROW_LABEL}">Language</td><td>${escapeHtml(LOCALE_NAMES[locale].label)}</td></tr>` : ""}
          ${lead.practice_area ? `<tr><td style="${ROW_LABEL}">Matter</td><td>${escapeHtml(lead.practice_area)}</td></tr>` : ""}
          ${lead.city_slug ? `<tr><td style="${ROW_LABEL}">City</td><td>${escapeHtml(lead.city_slug)}</td></tr>` : ""}
          ${lead.incident_date ? `<tr><td style="${ROW_LABEL}">Incident</td><td>${escapeHtml(lead.incident_date)}</td></tr>` : ""}
          ${lead.description ? `<tr><td style="${ROW_LABEL} vertical-align: top;">Notes</td><td>${escapeHtml(lead.description).replace(/\n/g, "<br>")}</td></tr>` : ""}
  `;
}

/** Page path only: no query string, so no click id or other parameters. */
function pagePath(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return null;
  }
}

/**
 * Where a NOT STORED enquiry came from, so it can still be matched to its ad
 * click when it is entered by hand (OPS-666). The click id is left out for a
 * browser that sends Global Privacy Control.
 */
function sourceRowsHtml(
  lead: {
    landing_url?: string | null;
    utm_source?: string | null;
    utm_medium?: string | null;
    utm_campaign?: string | null;
    gclid?: string | null;
  },
  sharingOptedOut: boolean,
): string {
  const rows: [string, string | null | undefined][] = [
    ["Landing page", pagePath(lead.landing_url)],
    ["Source", lead.utm_source],
    ["Medium", lead.utm_medium],
    ["Campaign", lead.utm_campaign],
    ["Google click id", sharingOptedOut ? null : lead.gclid],
  ];
  return rows
    .filter(([, v]) => Boolean(v))
    .map(
      ([label, v]) =>
        `<tr><td style="${ROW_LABEL}">${label}</td><td>${escapeHtml(String(v))}</td></tr>`,
    )
    .join("\n          ");
}

// MMG-M10: how far back an identical enquiry counts as the same one sent twice.
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

/**
 * The id of a lead with the same name, phone and description, stored in the
 * last 10 minutes, or null. Best effort: any error, an unknown query method or
 * no answer reads as "none", so the enquiry is stored as usual. A clean
 * enquiry never matches a row stored as spam, so a visitor who fixes what
 * tripped the spam check reaches the firm as a new lead.
 */
async function findRecentDuplicate(
  supabase: ReturnType<typeof getServiceSupabase>,
  fullName: string,
  phone: string,
  description: string | null,
  isSpam: boolean,
): Promise<string | null> {
  try {
    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
    const { data, error } = await supabase
      .from("leads")
      .select("id, full_name, description, status")
      .eq("phone", phone)
      .gte("created_at", since)
      .limit(5);
    if (error || !Array.isArray(data)) return null;
    const rows = data as {
      id?: unknown;
      full_name?: unknown;
      description?: unknown;
      status?: unknown;
    }[];
    const same = rows.find(
      (r) =>
        typeof r.id === "string" &&
        r.full_name === fullName &&
        (r.description ?? null) === description &&
        (isSpam || r.status !== "spam"),
    );
    return same ? (same.id as string) : null;
  } catch {
    return null;
  }
}

// MMG-M8: attempts of any kind, and checked enquiries, per address and hour.
const ATTEMPTS_PER_HOUR = 20;
const ENQUIRIES_PER_HOUR = 5;
// MMG-M10: the action the v3 form's widget sets (src/components/v3/v3-lead-form.tsx).
const LEAD_FORM_TURNSTILE_ACTION = "lead-form";

function rateLimited(retryAfterSeconds: number) {
  return NextResponse.json(
    { ok: false, error: "rate-limited", retryAfterSeconds },
    { status: 429, headers: { "retry-after": String(retryAfterSeconds) } },
  );
}

export async function POST(request: NextRequest) {
  const ip = parseClientIp(
    request.headers.get("x-forwarded-for"),
    request.headers.get("x-real-ip"),
    // MMG-21: Cloudflare's own header wins; x-forwarded-for's first hop is the client's to forge.
    request.headers.get("cf-connecting-ip"),
  );
  const userAgent = request.headers.get("user-agent") ?? undefined;

  // MMG-M8: two counters per address and hour. Every request counts toward a
  // wide limit of attempts, so a script still meets a wall before any parsing.
  // Only a request that passed validation and Turnstile counts toward the
  // limit of 5 enquiries, so a visitor who fixes a typo, or several people
  // behind one office or carrier address, are not locked out by failed tries.
  const attempts = await checkRateLimit(`leads-attempt:${ip}`, ATTEMPTS_PER_HOUR);
  if (!attempts.allowed) return rateLimited(attempts.retryAfterSeconds);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid-json" },
      { status: 400 },
    );
  }

  const parsed = LeadSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: "validation-failed",
        issues: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }

  const turnstile = await verifyTurnstile(
    parsed.data.turnstileToken,
    ip,
    LEAD_FORM_TURNSTILE_ACTION,
  );
  if (!turnstile.ok) {
    // Log the Cloudflare error code (not the token/IP) so a misconfigured
    // widget is diagnosable from the Vercel runtime logs. Common reasons:
    // "turnstile-secret-missing" (TURNSTILE_SECRET_KEY unset), "missing-token"
    // (widget failed client-side — usually a hostname not allow-listed for the
    // site key), "invalid-input-secret" (secret/site-key pair mismatch).
    console.warn(`[leads] turnstile verification failed: ${turnstile.reason}`);
    // MMG-M10: the reason stays in the log above; the visitor (or a script) is not told why.
    return NextResponse.json(
      { ok: false, error: "turnstile-failed" },
      { status: 400 },
    );
  }

  const limit = await checkRateLimit(`leads:${ip}`, ENQUIRIES_PER_HOUR);
  if (!limit.allowed) return rateLimited(limit.retryAfterSeconds);

  // MMG-9: with no data store this enquiry cannot be kept. Answer the same 500 as a failed
  // insert so the front Worker holds it (src/lib/cloudflare/lead-hold.ts) and the visitor is
  // never thanked for an enquiry that was dropped. It sits after validation and Turnstile
  // because the front Worker reads this answer as "checked, not stored". Only a local
  // `next dev` without a database keeps the old stub answer below.
  if (!isSupabaseConfigured() && process.env.NODE_ENV !== "development") {
    console.error("[leads] no data store configured, enquiry not stored");
    await recordLeadEvent("not-stored", `ns-${crypto.randomUUID()}`);
    return NextResponse.json(
      { ok: false, error: "db-insert-failed" },
      { status: 500 },
    );
  }

  const isSpam = detectSpam({
    fullName: parsed.data.full_name,
    description: parsed.data.description,
    honeypot: parsed.data.hp_q7,
    company: parsed.data.company,
    elapsedMs: parsed.data.elapsed_ms,
  });

  const consentAt = new Date().toISOString();
  const locale = parsed.data.locale;
  const localeTag = locale ? LOCALE_LEAD_TAG[locale] : null;

  // Resolve foreign keys via slug → uuid lookup. Each is best-effort.
  let persisted = false;

  if (isSupabaseConfigured()) {
    // The lookups and the insert run as one unit under one deadline (OPS-347).
    // It never throws: a throw or a deadline both read as "not stored".
    const storeLead = async () => {
      try {
        if (forcedInsertFailure()) return null;
        const supabase = getServiceSupabase();
        let practiceAreaId: string | null = null;
        let countyId: string | null = null;
        let cityId: string | null = null;

        if (parsed.data.practice_area) {
          const { data } = await supabase
            .from("practice_areas")
            .select("id")
            .eq("slug", parsed.data.practice_area)
            .maybeSingle();
          practiceAreaId = data?.id ?? null;
        }
        if (parsed.data.county_slug) {
          const { data } = await supabase
            .from("counties")
            .select("id")
            .eq("slug", parsed.data.county_slug)
            .maybeSingle();
          countyId = data?.id ?? null;
        }
        if (parsed.data.city_slug && countyId) {
          const { data } = await supabase
            .from("cities")
            .select("id")
            .eq("slug", parsed.data.city_slug)
            .eq("county_id", countyId)
            .maybeSingle();
          cityId = data?.id ?? null;
        }

        // MMG-M10: a double click, or a retry after a slow answer, sends the
        // same enquiry twice. The same name, phone and description within 10
        // minutes is answered as stored, without a second row or email.
        const duplicateOf = await findRecentDuplicate(
          supabase,
          parsed.data.full_name,
          parsed.data.phone,
          parsed.data.description ?? null,
          isSpam,
        );
        if (duplicateOf) {
          return { supabase, leadId: duplicateOf, duplicate: true as const };
        }

        const insertResult = await supabase
          .from("leads")
          .insert({
            full_name: parsed.data.full_name,
            email: parsed.data.email ?? null,
            phone: parsed.data.phone,
            preferred_contact: parsed.data.preferred_contact ?? "phone",
            practice_area_id: practiceAreaId,
            county_id: countyId,
            city_id: cityId,
            incident_date: parsed.data.incident_date ?? null,
            description: parsed.data.description ?? null,
            has_attorney: parsed.data.has_attorney ?? false,
            consent_contact: parsed.data.consent_contact,
            consent_text: consentTextFor(locale),
            tags: localeTag ? [localeTag] : [],
            consent_ip: ip,
            consent_ts: consentAt,
            source_url: parsed.data.source_url ?? null,
            landing_url: parsed.data.landing_url ?? null,
            utm_source: parsed.data.utm_source ?? null,
            utm_medium: parsed.data.utm_medium ?? null,
            utm_campaign: parsed.data.utm_campaign ?? null,
            utm_term: parsed.data.utm_term ?? null,
            utm_content: parsed.data.utm_content ?? null,
            gclid: parsed.data.gclid ?? null,
            referrer: parsed.data.referrer ?? null,
            user_agent: userAgent ?? null,
            status: isSpam ? "spam" : "new",
          })
          .select("id")
          .maybeSingle();

        if (insertResult.error) {
          console.warn("[leads] insert error:", insertResult.error.message);
          return null;
        }
        return {
          supabase,
          leadId: insertResult.data?.id ?? null,
          duplicate: false as const,
        };
      } catch {
        // No message: an error object can carry a row. The deadline and the
        // insert error above are the only signals the route needs.
        return null;
      }
    };

    const stored = await withDeadline(storeLead(), STORE_DEADLINE_MS);

    if (!stored) {
      // OPS-372: counted in R2, not in the database that just refused it (health: failedStores24h).
      // Counted whether or not the NOT STORED email below leaves (OPS-347).
      await recordLeadEvent("not-stored", `ns-${crypto.randomUUID()}`);
      // The store did not answer or refused the row. A spam lead, or a site
      // with no notify address, ends exactly as before: 500. A real lead goes
      // to the firm by email only, marked NOT STORED, and the visitor is told
      // "received" only when that email was accepted.
      if (isSpam || !env.LEAD_NOTIFY_EMAIL) {
        return NextResponse.json(
          { ok: false, error: "db-insert-failed" },
          { status: 500 },
        );
      }
      const rows = leadRowsHtml(parsed.data, locale, localeTag);
      const html = `
        <h2 style="font-family: ui-sans-serif, sans-serif; margin: 0 0 12px;">NOT STORED: enter this enquiry by hand</h2>
        <p style="font-family: ui-sans-serif, sans-serif; font-size: 14px;">The site's database did not answer, so this enquiry exists only in this email. Enter it in the admin when the site is back.</p>
        <table style="font-family: ui-sans-serif, sans-serif; font-size: 14px; border-collapse: collapse;">
          ${rows}
          <tr><td style="${ROW_LABEL}">Consent text</td><td>${escapeHtml(consentTextFor(locale))}</td></tr>
          <tr><td style="${ROW_LABEL}">Consent time</td><td>${escapeHtml(consentAt)}</td></tr>
          <tr><td style="${ROW_LABEL}">IP</td><td>${escapeHtml(ip)}</td></tr>
          ${sourceRowsHtml(parsed.data, request.headers.get("sec-gpc") === "1")}
        </table>
        <hr style="margin: 24px 0; border: none; border-top: 1px solid #eee;" />
        <p style="font-family: ui-sans-serif, sans-serif; font-size: 12px; color: #888;">
          Sent by ${FIRM.legalName} intake system. ${FIRM_FULL_ADDRESS}.
        </p>
      `;
      let emailed = false;
      try {
        const sent = await withDeadline(
          sendEmail({
            to: env.LEAD_NOTIFY_EMAIL,
            subject: `NOT STORED, enter by hand: New lead: ${parsed.data.full_name}`,
            html,
            replyTo: parsed.data.email ?? undefined,
          }),
          NOT_STORED_EMAIL_DEADLINE_MS,
        );
        emailed = Boolean(sent?.ok);
      } catch {
        emailed = false;
      }
      if (!emailed) {
        return NextResponse.json(
          { ok: false, error: "db-insert-failed" },
          { status: 500 },
        );
      }
      // One fixed line: no name, contact or text of the lead.
      console.warn("[leads] insert failed, sent by email only");
      const smsBody = `New lead (NOT STORED, see email): ${parsed.data.full_name} — ${parsed.data.phone}`;
      runAfterResponse("leads-notify-not-stored", async () => {
        const sms = await sendSms({ to: FIRM.phoneTel, body: smsBody });
        if (!sms.ok && sms.reason !== "twilio-unconfigured") {
          console.error(
            "[leads] sms notify failed for a lead that was not stored",
          );
        }
      });
      return NextResponse.json({ ok: true, persisted: false });
    }

    const { supabase, leadId } = stored;
    persisted = Boolean(leadId);

    // MMG-M10: the first copy already notified the firm and wrote the audit row.
    if (stored.duplicate) {
      console.info("[leads] same enquiry again within 10 minutes, not stored twice");
      return NextResponse.json({ ok: true, persisted: true });
    }

    // Audit log entry. Best-effort, after the response; never fails the
    // request. runAfterResponse keeps it alive on Cloudflare Workers.
    if (leadId) {
      runAfterResponse("leads-audit", async () => {
        const { error } = await supabase.from("audit_log").insert({
          entity: "leads",
          entity_id: leadId,
          action: isSpam ? "create_spam" : "create",
          ip,
        });
        if (error) console.warn("[leads] audit error:", error.message);
      });
    }

    // OPS-372: one pointer to the Leads board for a stored enquiry, after the response. No name,
    // phone, email or text goes in it. Spam sends none: the board is for enquiries to answer.
    if (leadId && !isSpam) {
      const pointerLeadId = leadId;
      // Sorting, the approver alert and the instant note (below), started once by whichever
      // after-response task comes first. The phone alert reads its answer.
      let started: ReturnType<typeof onNewLead> | null = null;
      const sortedOnce = () =>
        (started ??= onNewLead(pointerLeadId, {
          fullName: parsed.data.full_name,
          email: parsed.data.email,
          description: parsed.data.description,
          practiceArea: parsed.data.practice_area,
          incidentDate: parsed.data.incident_date,
          hasAttorney: parsed.data.has_attorney,
          locale,
        }));
      // Automatic lead replies (docs/lead-replies.md): sorting, the approver alert and the fixed
      // instant note, each behind its own switch and all off by default. Only for a new enquiry
      // stored by this request: a duplicate returned above, and an enquiry replayed later from
      // the hold never passes here, so neither can get a second or a late note.
      runAfterResponse("leads-auto-replies", sortedOnce);
      runAfterResponse("leads-last-stored", () => recordLastStored());
      // OPS-379: the reply draft comes after the pointer, and only when the pointer reached the
      // board (updateLead on a siteRef with no board row fails). The draft is built from the values
      // held here, never from a second database read, and never holds an email address or phone.
      // OPS-495: then ONE phone alert to the desk, after the draft try, so it can say a reply waits
      // for approval. It goes whatever the pointer or draft did (finally), and carries the case type,
      // the city and the call-back clock only, never a name, number or message. An enquiry that
      // sorting filed as spam gets none. When sorting gives no answer in time the alert goes: a
      // needless alert is better than a person nobody calls. A wrongly filed one still shows on the
      // dashboard under Needs attention, and the firm's email below goes for it as before.
      const receivedAt = new Date();
      runAfterResponse("leads-pointer", async () => {
        let drafted = false;
        try {
          const pageId = await sendPointer({
            subjectId: pointerLeadId,
            source: "Form",
            kind: "case evaluation",
            receivedAt,
            adminPath: `/admin/leads/${pointerLeadId}`,
            channel: channelFor(parsed.data) ?? undefined,
          });
          if (!pageId) return;
          const draft = await draftForLead(pointerLeadId, {
            fullName: parsed.data.full_name,
            practiceArea: parsed.data.practice_area,
            city: parsed.data.city_slug,
            incidentDate: parsed.data.incident_date,
            description: parsed.data.description,
          });
          drafted = draft.ok;
        } finally {
          const sorted = await withDeadline(sortedOnce(), SORT_WAIT_MS);
          if (sorted?.sort?.class !== "spam") {
            await notifyDesk(
              leadNote({
                id: pointerLeadId,
                practiceArea: parsed.data.practice_area,
                city: parsed.data.city_slug,
                drafted,
                receivedAt,
              }),
            );
          }
        }
      });
      // OPS-497: one staff note (likely matter, dates they wrote). It does not wait on the board
      // pointer, is made from the values held here, and does nothing while LEAD_INTAKE_PREP is not
      // "1" (staging only until the owner turns it on). Never shown or sent to the person.
      runAfterResponse("leads-intake-prep", async () => {
        await prepForLead(pointerLeadId, {
          practiceArea: parsed.data.practice_area,
          incidentDate: parsed.data.incident_date,
          description: parsed.data.description,
        });
      });
    }

    if (!isSpam && env.LEAD_NOTIFY_EMAIL) {
      const subject = `New lead: ${parsed.data.full_name}`;
      const adminUrl = leadId ? `${siteUrl()}/admin/leads/${leadId}` : null;
      const html = `
        <h2 style="font-family: ui-sans-serif, sans-serif; margin: 0 0 12px;">New consultation request</h2>
        <table style="font-family: ui-sans-serif, sans-serif; font-size: 14px; border-collapse: collapse;">
          ${leadRowsHtml(parsed.data, locale, localeTag)}
        </table>
        ${adminUrl ? `<p style="font-family: ui-sans-serif, sans-serif; font-size: 14px; margin-top: 16px;"><a href="${adminUrl}">Open in admin →</a></p>` : ""}
        <hr style="margin: 24px 0; border: none; border-top: 1px solid #eee;" />
        <p style="font-family: ui-sans-serif, sans-serif; font-size: 12px; color: #888;">
          Sent by ${FIRM.legalName} intake system. ${FIRM_FULL_ADDRESS}.
        </p>
      `;
      // Notifications run after the response so they never slow the visitor
      // down, and runAfterResponse keeps them alive until they finish (a
      // bare `void` was cancelled on Cloudflare Workers). Failures are logged
      // with the lead ID so the admin can recover by calling the firm.
      const notifyTo = env.LEAD_NOTIFY_EMAIL;
      const replyTo = parsed.data.email ?? undefined;
      const smsBody = `New lead: ${parsed.data.full_name} — ${parsed.data.phone}`;
      runAfterResponse("leads-notify", async () => {
        // MMG-M9: the email is tried up to three times (src/lib/email/retry.ts).
        const [email, sms] = await Promise.allSettled([
          sendWithRetry(() => sendEmail({ to: notifyTo, subject, html, replyTo })),
          sendSms({ to: FIRM.phoneTel, body: smsBody }),
        ]);
        if (email.status === "rejected" || !email.value.ok) {
          const why =
            email.status === "rejected"
              ? String(email.reason)
              : (email.value.error ?? "unknown");
          console.error(
            `[leads] email notify failed for lead=${leadId ?? "?"}: ${why}`,
          );
        }
        if (
          sms.status === "rejected" ||
          (!sms.value.ok && sms.value.reason !== "twilio-unconfigured")
        ) {
          const why =
            sms.status === "rejected"
              ? String(sms.reason)
              : (sms.value.reason ?? "unknown");
          console.error(
            `[leads] sms notify failed for lead=${leadId ?? "?"}: ${why}`,
          );
        }
      });
    }
  } else {
    if (process.env.NODE_ENV !== "production") {
      // No PII in logs (firm hard rule) — record only that a lead was
      // discarded and whether it was flagged spam, never the name/contact.
      console.info("[lead-stub] no Supabase configured — discarding lead", {
        spam: isSpam,
      });
    }
  }

  // A non-personal acknowledgement, not a lead ID or spam classification.
  // The development stub must never be counted as a stored submission.
  return NextResponse.json({ ok: true, persisted });
}
