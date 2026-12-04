import { NextResponse, type NextRequest } from "next/server";

import { requireCronAuth } from "@/lib/cron/auth";
import { getHeldBucket } from "@/lib/leads/held-bucket";
import { notifyReplayed } from "@/lib/leads/replay-notify";
import {
  replayHeld,
  replayLogLine,
  type ReplayMode,
} from "@/lib/leads/replay-held";
import { getServiceSupabase } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Replay of held enquiries (OPS-399): puts what the front Worker kept under
 * `held-leads/` while the database was down into `leads`, sends the usual
 * notification and deletes each object only after its insert succeeded.
 * Authorized by CRON_SECRET as "Authorization: Bearer <CRON_SECRET>" (see
 * src/lib/cron/auth.ts); never by a visitor. Every 15 minutes (schedules.ts).
 *
 *   ?dry=1       lists, reads and checks, inserts and deletes nothing
 *   ?selftest=1  the same, over held-leads/selftest/replay/ only (staging smoke)
 *
 * The body and the one log line hold counts only, no lead field.
 */
async function handle(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;

  const params = new URL(request.url).searchParams;
  const mode: ReplayMode =
    params.get("selftest") === "1"
      ? "selftest"
      : params.get("dry") === "1"
        ? "dry"
        : "live";

  const bucket = await getHeldBucket();
  if (!bucket) {
    return NextResponse.json(
      { ok: false, error: "no-bucket" },
      { status: 503 },
    );
  }

  const db = getServiceSupabase();
  let result;
  try {
    result = await replayHeld({ bucket, db, mode });
  } catch {
    console.warn(`[replay-held] mode=${mode} failed`);
    return NextResponse.json(
      { ok: false, error: "replay-failed" },
      { status: 500 },
    );
  }
  console.info(replayLogLine(mode, result.counts));

  if (mode === "live" && result.inserted.length > 0) {
    await notifyReplayed(db, result.inserted);
  }

  return NextResponse.json(
    {
      ok: result.ok,
      ...(result.error ? { error: result.error } : {}),
      mode,
      ...result.counts,
    },
    { status: result.ok ? 200 : 500 },
  );
}

export const POST = handle;
export const GET = handle;
