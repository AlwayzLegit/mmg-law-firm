// MMG Law's wiring of the desk push (OPS-495): where devices live, the keys, the switch and the
// audit row. The rest of src/lib/push is site-neutral; a second client site copies the folder and
// writes its own version of this file.
//
// Worker settings (none are in wrangler.jsonc, so a deploy never turns alerts on by itself):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY  secrets, one pair per Worker (staging and production differ).
//                                        Without them the Settings section says alerts are not set up.
//   PUSH_ALERTS                          "on" sends lead alerts. Anything else: none (status "off").
//                                        The Settings test button works without it, so a phone can
//                                        be checked before the switch is turned on.
import "server-only";

import { FIRM } from "@/lib/constants";
import { siteUrl } from "@/lib/seo/canonical";
import { getServiceSupabase } from "@/lib/supabase/admin";

import { pushDeskWith, type DeskNote, type PushDeps, type PushOutcome } from "./desk-push";
import { r2DeviceStore, type DeviceBucket, type DeviceStore } from "./subscriptions";
import type { VapidKeys } from "./webpush";

/** The installed app's name, from the firm's name: "MMG Law Firm Desk". */
export const DESK_NAME = `${FIRM.legalName} Desk`;

type PushEnv = {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  PUSH_ALERTS?: string;
  NEXT_INC_CACHE_R2_BUCKET?: DeviceBucket;
};

async function cfEnv(): Promise<PushEnv> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    return env as unknown as PushEnv;
  } catch {
    return {};
  }
}

function pick(env: PushEnv, name: "VAPID_PUBLIC_KEY" | "VAPID_PRIVATE_KEY" | "PUSH_ALERTS"): string {
  const v = env[name] ?? process.env[name];
  return typeof v === "string" ? v.trim() : "";
}

/** The VAPID pair from the Worker's secrets, or null when either half is missing. */
export async function vapidFromEnv(): Promise<VapidKeys | null> {
  const env = await cfEnv();
  const publicKey = pick(env, "VAPID_PUBLIC_KEY");
  const privateKey = pick(env, "VAPID_PRIVATE_KEY");
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: siteUrl() };
}

/** The public key a browser subscribes with (public by design). Null when alerts are not set up. */
export async function vapidPublicKey(): Promise<string | null> {
  return (await vapidFromEnv())?.publicKey ?? null;
}

/** True when PUSH_ALERTS is "on". */
export async function pushAlertsOn(): Promise<boolean> {
  return pick(await cfEnv(), "PUSH_ALERTS").toLowerCase() === "on";
}

/** The device store in the private bucket, or null with no Cloudflare context (next dev, tests). */
export async function deviceStore(): Promise<DeviceStore | null> {
  const bucket = (await cfEnv()).NEXT_INC_CACHE_R2_BUCKET;
  return bucket ? r2DeviceStore(bucket) : null;
}

export async function realPushDeps(extra: Partial<PushDeps> & { actorId?: string | null } = {}): Promise<PushDeps> {
  const { actorId = null, ...rest } = extra;
  const [store, vapid, enabled] = await Promise.all([deviceStore(), vapidFromEnv(), pushAlertsOn()]);
  return {
    store,
    vapid,
    enabled,
    appName: DESK_NAME,
    fetchFn: fetch,
    now: () => new Date(),
    currentAdmins: async (userIds) => {
      const { data, error } = await getServiceSupabase().from("admin_profiles").select("user_id").in("user_id", userIds);
      if (error) throw new Error("admin lookup failed");
      return new Set(((data ?? []) as Array<{ user_id: string }>).map((r) => String(r.user_id)));
    },
    audit: async (row) => {
      const { error } = await getServiceSupabase()
        .from("audit_log")
        .insert({ actor_id: actorId, entity: row.entity, entity_id: row.entityId, action: row.action, diff: row.meta });
      if (error) console.warn("[desk-push] audit error");
    },
    ...rest,
  };
}

/** What the call sites use, inside runAfterResponse or awaited in a cron. Never throws. */
export async function notifyDesk(note: DeskNote): Promise<PushOutcome | null> {
  try {
    return await pushDeskWith(await realPushDeps(), note);
  } catch {
    return null;
  }
}
