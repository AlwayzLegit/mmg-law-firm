import { NextResponse, type NextRequest } from "next/server";

import { requireCronAuth } from "@/lib/cron/auth";
import { runLeadPathTest } from "@/lib/leads/path-test";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The daily rehearsal of the after-response lead path (OPS-736, part 1 of OPS-730). POST only: the
 * scheduler posts it (schedules.ts, 16:41 UTC), as does the staging deploy check. Authorized by
 * CRON_SECRET as "Authorization: Bearer <CRON_SECRET>" (src/lib/cron/auth.ts); never by a visitor.
 *
 * It runs ONE made-up enquiry through the pointer, the reply draft, the email and the phone alert
 * and answers { at, ok, stages, reasons, devices }, the same fields as the marker that
 * /api/health shows (src/lib/leads/path-test.ts). The optional body { "off": "[stage]" } leaves one
 * stage out; it is honoured only where LEADS_REHEARSAL is "1" (staging), so the deploy check can
 * prove that a stage that does not work shows up.
 *
 * It touches: one rehearsal row on the Leads board, one draft for a made-up person (deleted again),
 * one email to Resend's test inbox, one phone alert for a made-up device. It never touches a row in
 * the leads table, a visitor, a real phone or the firm's inbox. The answer holds words, a count
 * and a time only.
 */
export async function POST(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;

  const limit = await checkRateLimit("lead-path-test", 3);
  if (!limit.allowed) {
    return NextResponse.json(
      { ok: false, reason: "rate limited" },
      { status: 429 },
    );
  }

  let off: string | null = null;
  try {
    const body: unknown = await request.json();
    const asked =
      body && typeof body === "object"
        ? (body as { off?: unknown }).off
        : undefined;
    if (typeof asked === "string") off = asked;
  } catch {
    // no body or not JSON: every stage runs
  }

  const result = await runLeadPathTest({ off });
  return NextResponse.json(result, { status: 200 });
}
