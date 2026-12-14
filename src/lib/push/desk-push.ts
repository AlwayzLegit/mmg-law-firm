// Desk phone alerts by Web Push (OPS-495, from JetNine OPS-473). One call per desk event:
// pushDeskWith sends the same short notice to every subscribed admin device and records ONE audit
// row, "<kind>.notify.push", beside the email and text the site already sends.
//
// The email and text stay as they are. A push never blocks the visitor's answer and never throws.
//
// Payload rule (OWASP Logging Cheat Sheet): the notice carries a kind, a case type, a city or
// minutes, nothing a visitor typed. It passes through Google's, Apple's or Mozilla's push service
// and shows on a lock screen, so no name, no address, no phone number and no message text goes in.
// Audit metadata holds counts and a status word only.
//
// This file knows nothing about MMG Law: the store, keys, audit and app name come in PushDeps
// (src/lib/push/site.ts builds them for this site), so another client site can reuse it unchanged.
import { isPushServiceEndpoint, listDevicesOf, type DeviceRow, type DeviceStore } from "./subscriptions";
import { encryptPayload, vapidAuthHeader, type VapidKeys } from "./webpush";

export type DeskNote = {
  /** The audit action prefix: "lead", "lead_message", "lead_sla", "test". The row is "<kind>.notify.push". */
  kind: string;
  /** The audit row's entity, for example "leads". */
  entity: string;
  entityId?: string | null;
  title: string;
  body: string;
  /** A desk path. Anything not under /admin becomes /admin. */
  path: string;
  /** Same tag on a later notice replaces the earlier one on the device. */
  tag?: string;
  ttlSeconds?: number;
};

export type PushStatus = "ok" | "partial" | "error" | "none_subscribed" | "not_configured" | "off";

export type PushOutcome = { status: PushStatus; devices: number; sent: number; failed: number; removed: number };

export type AuditRow = { action: string; entity: string; entityId: string | null; meta: Record<string, unknown> };

export type PushDeps = {
  store: DeviceStore | null;
  vapid: VapidKeys | null;
  fetchFn: typeof fetch;
  audit: (row: AuditRow) => Promise<void>;
  now: () => Date;
  /** The title used when a notice's own title scrubs to nothing. */
  appName: string;
  /** False: nothing is sent (status "off"). The test button passes true. */
  enabled: boolean;
  /** Only this admin's devices (the test button). Default: every device. */
  onlyUserId?: string;
  /** Per send, in milliseconds. */
  timeoutMs?: number;
  /**
   * The user ids among those given that are still admins. A device whose owner is not in the answer
   * gets nothing and is removed from the store, so an admin who lost access stops getting alerts.
   * When this throws, nothing is sent (status "error"): a lock screen must never show lead activity
   * to someone who may no longer be an admin. Unset (tests, the selftest): every owner counts.
   */
  currentAdmins?: (userIds: string[]) => Promise<Set<string>>;
};

const SEND_TIMEOUT_MS = 10_000;
export const DEFAULT_TTL_SECONDS = 4 * 3600;

/** Words that must never leave: an address sign, or a run of seven or more digits (a phone number). */
export function scrub(text: string, max: number): string {
  return text
    .replace(/@/g, "")
    .replace(/\+?\(?\d[\d\s().-]{5,}\d/g, (m) => (m.replace(/\D/g, "").length >= 7 ? "" : m))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function safePath(path: string): string {
  return /^\/admin(\/[\w\-./\[\]]*)?$/.test(path) && !path.includes("..") ? path : "/admin";
}

/** The JSON a device receives: exactly title, body, url and tag. */
export function buildPayload(note: DeskNote, appName: string): { title: string; body: string; url: string; tag: string } {
  return {
    title: scrub(note.title, 80) || appName,
    body: scrub(note.body, 160),
    url: safePath(note.path),
    tag: (note.tag ?? note.entityId ?? note.kind).replace(/[^\w:-]/g, "").slice(0, 80) || "desk",
  };
}

async function sendOne(deps: PushDeps, store: DeviceStore, vapid: VapidKeys, device: DeviceRow, bytes: Uint8Array, ttl: number): Promise<"ok" | "gone" | "fail"> {
  if (!isPushServiceEndpoint(device.endpoint)) {
    await store.markError(device.id, "bad endpoint", deps.now()).catch(() => undefined);
    return "fail";
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? SEND_TIMEOUT_MS);
  try {
    const body = await encryptPayload(bytes, { p256dh: device.p256dh, auth: device.auth });
    const authz = await vapidAuthHeader(device.endpoint, vapid, deps.now());
    const res = await deps.fetchFn(device.endpoint, {
      method: "POST",
      headers: {
        TTL: String(ttl),
        Urgency: "high",
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        Authorization: authz,
      },
      body: body as unknown as BodyInit,
      signal: ctl.signal,
      // Workers throw on redirect "error" (only "follow" and "manual" exist there), which failed
      // every production send on JetNine. "manual" returns the 3xx, and a 3xx counts as a failure.
      redirect: "manual",
    });
    if (res.status >= 200 && res.status < 300) {
      await store.markOk(device.id, deps.now()).catch(() => undefined);
      return "ok";
    }
    if (res.status === 404 || res.status === 410) {
      await store.remove(device.id).catch(() => undefined);
      return "gone";
    }
    await store.markError(device.id, `http ${res.status}`, deps.now()).catch(() => undefined);
    return "fail";
  } catch (err) {
    const timeout = err instanceof Error && err.name === "AbortError";
    // The error's own words, never the endpoint or keys, so the next failure can be read in the logs.
    if (!timeout) console.error(`[desk-push] send threw: ${err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "unknown"}`);
    await store.markError(device.id, timeout ? "timeout" : "send failed", deps.now()).catch(() => undefined);
    return "fail";
  } finally {
    clearTimeout(timer);
  }
}

/** Drops, and removes from the store, every device whose owner is no longer an admin. */
async function onlyCurrentAdmins(deps: PushDeps, store: DeviceStore, devices: DeviceRow[]): Promise<DeviceRow[]> {
  if (!deps.currentAdmins || devices.length === 0) return devices;
  const admins = await deps.currentAdmins([...new Set(devices.map((d) => d.userId))]);
  const keep: DeviceRow[] = [];
  for (const d of devices) {
    if (admins.has(d.userId)) keep.push(d);
    else await store.remove(d.id).catch(() => undefined);
  }
  return keep;
}

/** Sends one desk notice to the devices and records one audit row. Never throws. */
export async function pushDeskWith(deps: PushDeps, note: DeskNote): Promise<PushOutcome> {
  const empty = { devices: 0, sent: 0, failed: 0, removed: 0 };
  let outcome: PushOutcome = { status: "not_configured", ...empty };
  try {
    if (!deps.enabled) {
      outcome = { status: "off", ...empty };
    } else if (!deps.vapid) {
      outcome = { status: "not_configured", ...empty };
    } else if (!deps.store) {
      outcome = { status: "error", ...empty };
    } else {
      const store = deps.store;
      const stored = deps.onlyUserId ? await listDevicesOf(store, deps.onlyUserId) : await store.listAll();
      const devices = await onlyCurrentAdmins(deps, store, stored);
      if (devices.length === 0) {
        outcome = { status: "none_subscribed", ...empty };
      } else {
        const bytes = new TextEncoder().encode(JSON.stringify(buildPayload(note, deps.appName)));
        const ttl = Math.max(60, Math.min(note.ttlSeconds ?? DEFAULT_TTL_SECONDS, 24 * 3600));
        const results = await Promise.all(devices.map((d) => sendOne(deps, store, deps.vapid as VapidKeys, d, bytes, ttl)));
        const sent = results.filter((r) => r === "ok").length;
        const removed = results.filter((r) => r === "gone").length;
        const failed = results.length - sent - removed;
        outcome = {
          status: sent === results.length ? "ok" : sent > 0 ? "partial" : "error",
          devices: devices.length,
          sent,
          failed,
          removed,
        };
      }
    }
  } catch {
    outcome = { status: "error", ...empty };
  }
  // "off" writes no row: with the switch off, nothing happened worth a line in the log.
  if (outcome.status !== "off") {
    try {
      await deps.audit({
        action: `${note.kind}.notify.push`,
        entity: note.entity,
        entityId: note.entityId ?? null,
        meta: { status: outcome.status, devices: outcome.devices, sent: outcome.sent, failed: outcome.failed, removed: outcome.removed },
      });
    } catch {
      console.error("[desk-push] audit failed (non-fatal)");
    }
  }
  if (outcome.status === "error" || outcome.status === "partial") console.error(`[desk-push] ${note.kind} ${outcome.status}`);
  return outcome;
}
