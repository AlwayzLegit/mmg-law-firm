import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { requireCronAuth } from "@/lib/cron/auth";
import { receiveMail } from "@/lib/leads/replies/site";
import { replyFlags } from "@/lib/leads/replies/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Where the mail Worker (cloudflare/mail-in) hands over one parsed inbound email
 * (docs/lead-replies.md, "Inbox"). It is called in-process by the MailIn entry point of this
 * Worker (cloudflare/worker.ts) with the Worker's own CRON_SECRET, so the mail Worker holds no
 * secret of the site. A caller without that bearer gets 401.
 *
 * It answers 404 while LEAD_INBOX is off, before anything is read. What happens to a message
 * (the thread of its enquiry, or the holding list) is decided in
 * src/lib/leads/replies/inbound.ts. The answer carries the outcome word only, never an address
 * or any text of the message.
 */
const Mail = z.object({
  to: z.string().min(3).max(320),
  from: z.string().min(3).max(320),
  subject: z.string().max(1000).nullish(),
  text: z.string().max(200_000).nullish(),
  messageId: z.string().max(1000).nullish(),
  authResults: z.string().max(4000).nullish(),
  attachmentCount: z.number().int().min(0).max(1000).optional(),
});

export async function POST(request: NextRequest) {
  if (!(await replyFlags()).inbox) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404 });
  }
  const denied = requireCronAuth(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid-json" }, { status: 400 });
  }
  const parsed = Mail.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid-mail" }, { status: 400 });
  }

  const result = await receiveMail(parsed.data);
  if (result.outcome === "off") {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404 });
  }
  if (result.outcome === "error") {
    // 500 so the mail Worker fails the delivery and the sending server tries again.
    return NextResponse.json({ ok: false, error: "not-stored" }, { status: 500 });
  }
  return NextResponse.json({
    ok: true,
    outcome: result.outcome,
    ...(result.outcome === "held" ? { reason: result.reason } : {}),
  });
}
