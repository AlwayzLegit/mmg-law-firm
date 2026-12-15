// Web Push subscriptions of admin devices (OPS-495, from JetNine OPS-473). The endpoint, p256dh and
// auth values are secrets of one device: this module never returns them to a page and never logs
// them. A page gets id, label, created and last-ok times only.
//
// Storage is behind DeviceStore so the sender does not care where devices live. MMG Law keeps them
// in the private R2 bucket the app already binds (r2DeviceStore below), like the reply drafts and
// held enquiries: no database migration, and staging and production each have their own bucket.
// Another client site can give its own store (a table, KV) and reuse the rest of src/lib/push.
//
// Standard: OWASP SSRF Prevention. The server will POST to the endpoint a browser hands it, so an
// endpoint is accepted only when it is https and on the host list of a real push service.
import { b64uToBytes } from "./webpush";

const EXACT_HOSTS = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);
const HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com", ".push.services.mozilla.com"];

export type SubscriptionInput = { endpoint: string; p256dh: string; auth: string; deviceLabel?: string | null };

export function isPushServiceEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  return EXACT_HOSTS.has(host) || HOST_SUFFIXES.some((s) => host.endsWith(s));
}

export type Validated =
  | { ok: true; value: { endpoint: string; p256dh: string; auth: string; deviceLabel: string } }
  | { ok: false; error: string };

export function validateSubscription(input: unknown): Validated {
  if (!input || typeof input !== "object") return { ok: false, error: "invalid" };
  const i = input as Record<string, unknown>;
  const endpoint = typeof i.endpoint === "string" ? i.endpoint : "";
  const p256dh = typeof i.p256dh === "string" ? i.p256dh : "";
  const auth = typeof i.auth === "string" ? i.auth : "";
  if (endpoint.length > 1000 || !isPushServiceEndpoint(endpoint)) return { ok: false, error: "endpoint" };
  try {
    if (b64uToBytes(p256dh).length !== 65) return { ok: false, error: "keys" };
    if (b64uToBytes(auth).length !== 16) return { ok: false, error: "keys" };
  } catch {
    return { ok: false, error: "keys" };
  }
  const label =
    typeof i.deviceLabel === "string" ? i.deviceLabel.replace(/[^\w .,()'/-]/g, "").trim().slice(0, 60) : "";
  return { ok: true, value: { endpoint, p256dh, auth, deviceLabel: label || "Phone" } };
}

export type DeviceRow = {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel: string;
  createdAt: string;
  lastOkAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
};

export type DeviceView = {
  id: string;
  deviceLabel: string;
  createdAt: string;
  lastOkAt: string | null;
  lastError: string | null;
};

/** Where devices live. Every method may throw; the callers catch. */
export interface DeviceStore {
  /** Saves one device. The same endpoint saved again updates its keys, label and owner. */
  save(userId: string, value: { endpoint: string; p256dh: string; auth: string; deviceLabel: string }, now: Date): Promise<DeviceRow>;
  listAll(): Promise<DeviceRow[]>;
  remove(id: string): Promise<void>;
  markOk(id: string, at: Date): Promise<void>;
  /** A status word only, for example "http 413". Never a response body. */
  markError(id: string, word: string, at: Date): Promise<void>;
}

export function toView(r: DeviceRow): DeviceView {
  return { id: r.id, deviceLabel: r.deviceLabel || "Phone", createdAt: r.createdAt, lastOkAt: r.lastOkAt, lastError: r.lastError };
}

export async function saveSubscription(store: DeviceStore, userId: string, input: unknown, now = new Date()): Promise<Validated> {
  const v = validateSubscription(input);
  if (!v.ok) return v;
  await store.save(userId, v.value, now);
  return v;
}

export async function listForUser(store: DeviceStore, userId: string): Promise<DeviceView[]> {
  const rows = (await store.listAll()).filter((r) => r.userId === userId);
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(toView);
}

export async function listDevicesOf(store: DeviceStore, userId: string): Promise<DeviceRow[]> {
  return (await store.listAll()).filter((r) => r.userId === userId);
}

/** An admin removes their own device only. */
export async function removeOwn(store: DeviceStore, userId: string, id: string): Promise<boolean> {
  const mine = (await store.listAll()).find((r) => r.id === id && r.userId === userId);
  if (!mine) return false;
  await store.remove(id);
  return true;
}

// ── R2 store ────────────────────────────────────────────────────────────────

export const DEVICE_PREFIX = "push-devices/";
const ID = /^[a-f0-9]{32}$/;

export type DeviceBucket = {
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  delete(key: string): Promise<unknown>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
};

/** The id of a device: the first 32 hex characters of the SHA-256 of its endpoint. */
export async function deviceId(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function keyOf(id: string): string {
  if (!ID.test(id)) throw new Error("bad device id");
  return `${DEVICE_PREFIX}${id}.json`;
}

function parse(text: string): DeviceRow | null {
  try {
    const o = JSON.parse(text) as Partial<DeviceRow>;
    if (typeof o.id !== "string" || typeof o.userId !== "string" || typeof o.endpoint !== "string") return null;
    if (typeof o.p256dh !== "string" || typeof o.auth !== "string") return null;
    return {
      id: o.id,
      userId: o.userId,
      endpoint: o.endpoint,
      p256dh: o.p256dh,
      auth: o.auth,
      deviceLabel: typeof o.deviceLabel === "string" ? o.deviceLabel : "Phone",
      createdAt: typeof o.createdAt === "string" ? o.createdAt : new Date(0).toISOString(),
      lastOkAt: o.lastOkAt ?? null,
      lastError: o.lastError ?? null,
      lastErrorAt: o.lastErrorAt ?? null,
    };
  } catch {
    return null;
  }
}

/** At most this many devices are read for one alert; a desk has a handful. */
const MAX_DEVICES = 50;

export function r2DeviceStore(bucket: DeviceBucket): DeviceStore {
  async function read(id: string): Promise<DeviceRow | null> {
    const obj = await bucket.get(keyOf(id));
    return obj ? parse(await obj.text()) : null;
  }
  async function write(row: DeviceRow): Promise<void> {
    await bucket.put(keyOf(row.id), JSON.stringify(row), { httpMetadata: { contentType: "application/json" } });
  }
  return {
    async save(userId, value, now) {
      const id = await deviceId(value.endpoint);
      const old = await read(id);
      const row: DeviceRow = {
        id,
        userId,
        endpoint: value.endpoint,
        p256dh: value.p256dh,
        auth: value.auth,
        deviceLabel: value.deviceLabel,
        createdAt: old?.createdAt ?? now.toISOString(),
        lastOkAt: old?.lastOkAt ?? null,
        lastError: null,
        lastErrorAt: null,
      };
      await write(row);
      return row;
    },
    async listAll() {
      const keys: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix: DEVICE_PREFIX, cursor, limit: 100 });
        for (const o of page.objects) keys.push(o.key);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor && keys.length < MAX_DEVICES);
      const rows = await Promise.all(
        keys.slice(0, MAX_DEVICES).map(async (k) => {
          const obj = await bucket.get(k);
          return obj ? parse(await obj.text()) : null;
        }),
      );
      return rows.filter((r): r is DeviceRow => r !== null);
    },
    async remove(id) {
      await bucket.delete(keyOf(id));
    },
    async markOk(id, at) {
      const row = await read(id);
      if (row) await write({ ...row, lastOkAt: at.toISOString(), lastError: null, lastErrorAt: null });
    },
    async markError(id, word, at) {
      const row = await read(id);
      if (row) await write({ ...row, lastError: word.slice(0, 40), lastErrorAt: at.toISOString() });
    },
  };
}

/** A store in memory, for tests and the staging selftest. */
export function memoryDeviceStore(initial: DeviceRow[] = []): DeviceStore & { rows: Map<string, DeviceRow> } {
  const rows = new Map(initial.map((r) => [r.id, r]));
  return {
    rows,
    async save(userId, value, now) {
      const id = await deviceId(value.endpoint);
      const old = rows.get(id);
      const row: DeviceRow = {
        id,
        userId,
        ...value,
        createdAt: old?.createdAt ?? now.toISOString(),
        lastOkAt: old?.lastOkAt ?? null,
        lastError: null,
        lastErrorAt: null,
      };
      rows.set(id, row);
      return row;
    },
    async listAll() {
      return [...rows.values()];
    },
    async remove(id) {
      rows.delete(id);
    },
    async markOk(id, at) {
      const r = rows.get(id);
      if (r) rows.set(id, { ...r, lastOkAt: at.toISOString(), lastError: null, lastErrorAt: null });
    },
    async markError(id, word, at) {
      const r = rows.get(id);
      if (r) rows.set(id, { ...r, lastError: word.slice(0, 40), lastErrorAt: at.toISOString() });
    },
  };
}
