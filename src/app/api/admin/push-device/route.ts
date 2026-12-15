import { NextResponse } from "next/server";

import { requireAdmin } from "@/lib/auth/require-admin";
import { deviceStore } from "@/lib/push/site";
import { saveSubscription } from "@/lib/push/subscriptions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/admin/push-device (OPS-495). The desk service worker posts a renewed subscription here
 * when a browser rotates it (pushsubscriptionchange), so a phone keeps its alerts without anyone
 * pressing the button again. Same origin and a signed-in admin only. Nothing in the answer holds
 * the endpoint or the keys.
 */
export async function POST(request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) {
    return NextResponse.json({ ok: false }, { status: 403 });
  }
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return NextResponse.json({ ok: false }, { status: 415 });
  }
  const { user } = await requireAdmin();
  const store = await deviceStore();
  if (!store) return NextResponse.json({ ok: false }, { status: 503 });
  let body: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  try {
    const r = await saveSubscription(store, user.id, {
      endpoint: typeof body.endpoint === "string" ? body.endpoint : "",
      p256dh: typeof body.keys?.p256dh === "string" ? body.keys.p256dh : "",
      auth: typeof body.keys?.auth === "string" ? body.keys.auth : "",
      deviceLabel: "Phone",
    });
    return NextResponse.json({ ok: r.ok }, { status: r.ok ? 200 : 400 });
  } catch {
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
