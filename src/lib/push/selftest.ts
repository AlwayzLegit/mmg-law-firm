/**
 * Staging proof of the desk's phone alerts (OPS-495). It runs the real sender (pushDeskWith) with
 * this Worker's own VAPID keys and alert switch, against one made-up device whose keys exist only
 * for this check, and a fetch that never leaves the Worker: it checks the VAPID signature against
 * the Worker's public key and decrypts the body with the made-up device's key, as a push service
 * and a phone would. It also saves and removes one made-up device in the real device store, so the
 * bucket binding is proven too. Nothing reaches a push service and nothing reaches a person.
 *
 * The answer holds counts and yes or no only: never a key, an endpoint or the payload.
 */
import { pushDeskWith, type AuditRow, type PushStatus } from "./desk-push";
import { testNote } from "./notes";
import { deviceId, memoryDeviceStore, saveSubscription, type DeviceStore } from "./subscriptions";
import { b64uToBytes, bytesToB64u, decryptPayload, verifyVapidHeader, type VapidKeys } from "./webpush";

export type PushSelftest = {
  ok: boolean;
  keys: boolean;
  switchOn: boolean;
  status: PushStatus;
  signed: boolean;
  decrypted: boolean;
  audit: number;
  store: boolean;
};

const SELFTEST_USER = "push-selftest";
const SELFTEST_HOST = "https://fcm.googleapis.com/fcm/send/selftest-";

async function madeUpDevice() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const d = b64uToBytes(((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d as string);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = `${SELFTEST_HOST}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  return { input: { endpoint, p256dh: bytesToB64u(pub), auth: bytesToB64u(auth) }, endpoint, pub, d, auth };
}

/** Save, find and remove one made-up device in the given store. True when all three worked. */
async function storeRoundTrip(store: DeviceStore | null): Promise<boolean> {
  if (!store) return false;
  try {
    const dev = await madeUpDevice();
    const saved = await saveSubscription(store, SELFTEST_USER, dev.input);
    if (!saved.ok) return false;
    const found = (await store.listAll()).some((r) => r.endpoint === dev.endpoint);
    await store.remove(await deviceId(dev.endpoint));
    const gone = !(await store.listAll()).some((r) => r.endpoint === dev.endpoint);
    return found && gone;
  } catch {
    return false;
  }
}

export async function runPushSelftest(deps: {
  vapid: VapidKeys | null;
  enabled: boolean;
  realStore: DeviceStore | null;
  appName: string;
}): Promise<PushSelftest> {
  const store = memoryDeviceStore();
  const dev = await madeUpDevice();
  await saveSubscription(store, SELFTEST_USER, dev.input);

  let signed = false;
  let decrypted = false;
  const audits: AuditRow[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (deps.vapid) {
      signed = await verifyVapidHeader(headers.Authorization ?? "", String(url), deps.vapid.publicKey).catch(
        () => false,
      );
    }
    try {
      const body = new Uint8Array(init?.body as ArrayBuffer | Uint8Array);
      const plain = await decryptPayload(body, dev.d, dev.pub, dev.auth);
      const json = JSON.parse(new TextDecoder().decode(plain)) as { title?: unknown; url?: unknown };
      decrypted = typeof json.title === "string" && json.url === "/admin/settings";
    } catch {
      decrypted = false;
    }
    return new Response(null, { status: 201 });
  };

  const out = await pushDeskWith(
    {
      store,
      vapid: deps.vapid,
      fetchFn,
      enabled: deps.enabled,
      appName: deps.appName,
      audit: async (row) => {
        audits.push(row);
      },
      now: () => new Date(),
    },
    testNote(),
  );

  const storeOk = await storeRoundTrip(deps.realStore);
  const keys = Boolean(deps.vapid);
  return {
    ok: keys && deps.enabled && out.status === "ok" && signed && decrypted && audits.length === 1 && storeOk,
    keys,
    switchOn: deps.enabled,
    status: out.status,
    signed,
    decrypted,
    audit: audits.length,
    store: storeOk,
  };
}
