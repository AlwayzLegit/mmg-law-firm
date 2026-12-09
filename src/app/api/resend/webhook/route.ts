import { NextResponse } from "next/server";

import { env } from "@/lib/env";
import { verifyResendSignature } from "@/lib/email/resend-webhook";
import { getServiceSupabase } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Resend webhook. Receives email lifecycle events (delivered, opened, bounced,
 * complained) and updates the matching outbound message by its Resend id, so
 * the lead's thread shows whether an email actually landed and was opened.
 */
export async function POST(request: Request) {
  // Can't verify authenticity without the secret — acknowledge but don't write.
  if (!env.RESEND_WEBHOOK_SECRET) {
    return new NextResponse(null, { status: 200 });
  }

  const raw = await request.text();
  // MMG-L4: also refuses a signed request older or newer than five minutes.
  const ok = verifyResendSignature(
    env.RESEND_WEBHOOK_SECRET,
    request.headers.get("svix-id") ?? "",
    request.headers.get("svix-timestamp") ?? "",
    raw,
    request.headers.get("svix-signature") ?? "",
  );
  if (!ok) return new NextResponse("invalid signature", { status: 403 });

  let event: { type?: string; data?: { email_id?: string } };
  try {
    event = JSON.parse(raw);
  } catch {
    return new NextResponse(null, { status: 200 });
  }

  const emailId = event.data?.email_id;
  if (!emailId || !event.type) return new NextResponse(null, { status: 200 });

  const supabase = getServiceSupabase();

  switch (event.type) {
    case "email.delivered":
      // Don't downgrade an already-opened message back to delivered.
      await supabase
        .from("lead_messages")
        .update({ status: "delivered" })
        .eq("provider_id", emailId)
        .eq("direction", "outbound")
        .neq("status", "opened");
      break;
    case "email.opened":
      await supabase
        .from("lead_messages")
        .update({ status: "opened" })
        .eq("provider_id", emailId)
        .eq("direction", "outbound");
      break;
    case "email.bounced":
    case "email.complained":
      await supabase
        .from("lead_messages")
        .update({
          status: "failed",
          error:
            event.type === "email.bounced"
              ? "Email bounced."
              : "Recipient marked as spam.",
        })
        .eq("provider_id", emailId)
        .eq("direction", "outbound");
      break;
    default:
      // delivery_delayed, sent, etc. — no state change.
      break;
  }

  return new NextResponse(null, { status: 200 });
}
