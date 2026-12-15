/**
 * A text from a number that matches no lead (OPS-372). Until now the inbound webhook dropped it. Now
 * it is kept as a lead with source Text and pointed at the Crew's Leads board, so no enquiry or text
 * is lost and a missed one is seen the same day. The webhook still answers empty TwiML either way,
 * so Twilio never retries.
 *
 * Data minimisation: the pointer holds no number and no text; no log line holds either.
 */
import { runAfterResponse } from "@/lib/after-response";
import { leadNote } from "@/lib/push/notes";
import { notifyDesk } from "@/lib/push/site";
import type { getServiceSupabase } from "@/lib/supabase/admin";

import { recordLeadEvent } from "./lead-events";
import { sendPointer } from "./pointer";

/**
 * Carrier keywords: a STOP or HELP reply is not an enquiry. Case and surrounding spaces are
 * ignored. (Twilio answers STOP and HELP itself on the number.)
 */
const CARRIER_KEYWORDS = new Set([
  "STOP",
  "START",
  "HELP",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "STOPALL",
  "UNSTOP",
  "YES",
  "NO",
]);

export function isCarrierKeyword(body: string): boolean {
  return CARRIER_KEYWORDS.has(body.trim().toUpperCase());
}

type Supabase = ReturnType<typeof getServiceSupabase>;

export async function keepUnknownText(
  supabase: Supabase,
  text: {
    from: string;
    body: string;
    messageSid: string | null;
    lookupFailed?: boolean;
  },
): Promise<void> {
  try {
    // The lookup by phone failed, so this may be a known number: do not guess, count it as not stored.
    if (text.lookupFailed) {
      console.warn("[twilio] lead lookup failed, text not stored");
      await recordLeadEvent("not-stored", `ns-${crypto.randomUUID()}`);
      return;
    }
    const { data, error } = await supabase
      .from("leads")
      .insert({
        full_name: "Text from unknown number",
        phone: text.from,
        description: text.body.slice(0, 2000),
        status: "new",
      })
      .select("id")
      .maybeSingle();
    const leadId = data?.id ?? null;
    if (error || !leadId) {
      console.warn("[twilio] unknown text not stored");
      await recordLeadEvent("not-stored", `ns-${crypto.randomUUID()}`);
      return;
    }
    await supabase.from("lead_messages").insert({
      lead_id: leadId,
      channel: "sms",
      direction: "inbound",
      body: text.body.slice(0, 2000),
      status: "received",
      provider_id: text.messageSid,
    });
    const receivedAt = new Date();
    runAfterResponse("leads-pointer", () =>
      sendPointer({
        subjectId: leadId,
        source: "Text",
        kind: "text from unknown number",
        receivedAt,
        adminPath: `/admin/leads/${leadId}`,
      }),
    );
    // OPS-495: the desk's phones hear about it too. No number and no message text in the alert.
    runAfterResponse("desk-push", () =>
      notifyDesk(leadNote({ id: leadId, drafted: false, receivedAt })),
    );
  } catch {
    console.warn("[twilio] unknown text failed");
  }
}
