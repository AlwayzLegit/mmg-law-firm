"use server";

import { requireAdmin } from "@/lib/auth/require-admin";
import { pushDeskWith } from "@/lib/push/desk-push";
import { testNote } from "@/lib/push/notes";
import { deviceStore, realPushDeps } from "@/lib/push/site";
import { deviceId, removeOwn, saveSubscription } from "@/lib/push/subscriptions";

// Settings › Phone alerts (OPS-495). "Alert this phone" stores a Web Push subscription for the
// signed-in admin; "Send a test alert" pushes to that admin's own devices only. Any admin role may
// add their own phone (owner, staff and intake all answer leads). The endpoint and keys are never
// sent back to a page.

export type PushResult = { ok: true; message?: string; id?: string } | { ok: false; error: string };

export async function savePushSubscription(input: {
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel?: string;
}): Promise<PushResult> {
  const { user } = await requireAdmin();
  const store = await deviceStore();
  if (!store) return { ok: false, error: "Phone alerts are not available here." };
  try {
    const r = await saveSubscription(store, user.id, input);
    // The stored id, so Remove works on the new row before the page is reloaded.
    return r.ok ? { ok: true, id: await deviceId(r.value.endpoint) } : { ok: false, error: "This browser's alert address was not accepted." };
  } catch {
    return { ok: false, error: "Could not save this phone. Try again in a minute." };
  }
}

export async function removePushDevice(id: string): Promise<PushResult> {
  const { user } = await requireAdmin();
  const store = await deviceStore();
  if (!store) return { ok: false, error: "Phone alerts are not available here." };
  try {
    await removeOwn(store, user.id, String(id).slice(0, 64));
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not remove this phone." };
  }
}

export async function sendTestPush(): Promise<PushResult> {
  const { user } = await requireAdmin();
  // The test works while lead alerts are switched off, so a phone can be checked first.
  const out = await pushDeskWith(await realPushDeps({ onlyUserId: user.id, enabled: true, actorId: user.id }), testNote());
  if (out.status === "ok") return { ok: true, message: `Sent to ${out.sent} device${out.sent === 1 ? "" : "s"}.` };
  if (out.status === "partial") return { ok: true, message: `Sent to ${out.sent} of ${out.devices} devices.` };
  if (out.status === "none_subscribed") return { ok: false, error: "No device is added yet. Press Alert this phone first." };
  if (out.status === "not_configured") return { ok: false, error: "Phone alerts are not set up yet." };
  return { ok: false, error: "The alert did not go through. Try again in a minute." };
}
