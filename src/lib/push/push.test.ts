import { describe, expect, it } from "vitest";

import { buildPayload, pushDeskWith, safePath, scrub, type AuditRow, type DeskNote, type PushDeps } from "./desk-push";
import { caseWords, callBackWords, cityWords, leadNote, slaNote, textNote } from "./notes";
import {
  deviceId,
  isPushServiceEndpoint,
  listForUser,
  memoryDeviceStore,
  r2DeviceStore,
  removeOwn,
  saveSubscription,
  validateSubscription,
  type DeviceBucket,
} from "./subscriptions";
import { b64uToBytes, bytesToB64u, decryptPayload, generateVapidKeys, verifyVapidHeader } from "./webpush";

const NOTE: DeskNote = leadNote({
  id: "lead-1",
  practiceArea: "car-accidents",
  city: "glendale",
  drafted: true,
  receivedAt: new Date("2026-12-14T10:00:00Z"),
  now: new Date("2026-12-14T10:01:00Z"),
});

async function newDevice(host = "https://fcm.googleapis.com/fcm/send/") {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const d = b64uToBytes(((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d as string);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = `${host}${Math.random().toString(36).slice(2)}`;
  return { input: { endpoint, p256dh: bytesToB64u(pub), auth: bytesToB64u(auth) }, endpoint, pub, d, auth };
}

async function setup() {
  const store = memoryDeviceStore();
  const vapid = await generateVapidKeys();
  const audits: AuditRow[] = [];
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const deps = (fetchFn: typeof fetch, extra: Partial<PushDeps> = {}): PushDeps => ({
    store,
    vapid,
    fetchFn,
    enabled: true,
    appName: "Test Desk",
    audit: async (r) => {
      audits.push(r);
    },
    now: () => new Date(),
    ...extra,
  });
  const okFetch: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init as RequestInit });
    return new Response(null, { status: 201 });
  };
  return { store, vapid, audits, calls, deps, okFetch };
}

describe("desk push", () => {
  it("sends to every device, encrypted and signed, with one audit row of counts", async () => {
    const s = await setup();
    const a = await newDevice();
    const b = await newDevice("https://web.push.apple.com/");
    await saveSubscription(s.store, "u1", a.input);
    await saveSubscription(s.store, "u2", b.input);
    const out = await pushDeskWith(s.deps(s.okFetch), NOTE);
    expect(out).toEqual({ status: "ok", devices: 2, sent: 2, failed: 0, removed: 0 });
    const first = s.calls.find((c) => c.url === a.endpoint)!;
    const headers = first.init.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers.Urgency).toBe("high");
    expect(first.init.redirect).toBe("manual");
    expect(await verifyVapidHeader(headers.Authorization, a.endpoint, s.vapid.publicKey)).toBe(true);
    const plain = await decryptPayload(first.init.body as Uint8Array, a.d, a.pub, a.auth);
    const payload = JSON.parse(new TextDecoder().decode(plain));
    expect(Object.keys(payload).sort()).toEqual(["body", "tag", "title", "url"]);
    expect(payload).toEqual({
      title: "New lead: car accidents, Glendale",
      body: "Reply draft ready for your approval. Call back due in 14 min.",
      url: "/admin/leads/lead-1",
      tag: "lead-lead-1",
    });
    expect(s.audits).toEqual([
      { action: "lead.notify.push", entity: "leads", entityId: "lead-1", meta: { status: "ok", devices: 2, sent: 2, failed: 0, removed: 0 } },
    ]);
  });

  it("sends nothing and writes no row while the switch is off", async () => {
    const s = await setup();
    await saveSubscription(s.store, "u1", (await newDevice()).input);
    const out = await pushDeskWith(s.deps(s.okFetch, { enabled: false }), NOTE);
    expect(out.status).toBe("off");
    expect(s.calls).toHaveLength(0);
    expect(s.audits).toHaveLength(0);
  });

  it("says not_configured without keys and none_subscribed without devices", async () => {
    const s = await setup();
    expect((await pushDeskWith(s.deps(s.okFetch, { vapid: null }), NOTE)).status).toBe("not_configured");
    expect((await pushDeskWith(s.deps(s.okFetch), NOTE)).status).toBe("none_subscribed");
    expect(s.audits.map((a) => a.meta.status)).toEqual(["not_configured", "none_subscribed"]);
  });

  it("removes a device the push service says is gone, and marks a failure with a word only", async () => {
    const s = await setup();
    const gone = await newDevice();
    const bad = await newDevice();
    await saveSubscription(s.store, "u1", gone.input);
    await saveSubscription(s.store, "u1", bad.input);
    const fetchFn: typeof fetch = async (url) => new Response("secret body", { status: String(url) === gone.endpoint ? 410 : 413 });
    const out = await pushDeskWith(s.deps(fetchFn), NOTE);
    expect(out).toEqual({ status: "error", devices: 2, sent: 0, failed: 1, removed: 1 });
    const rows = await s.store.listAll();
    expect(rows).toHaveLength(1);
    expect(rows[0].lastError).toBe("http 413");
  });

  it("a thrown send is a failure, never a throw", async () => {
    const s = await setup();
    await saveSubscription(s.store, "u1", (await newDevice()).input);
    const out = await pushDeskWith(s.deps(async () => { throw new TypeError("network"); }), NOTE);
    expect(out.status).toBe("error");
  });

  it("the test button reaches only its own admin's devices", async () => {
    const s = await setup();
    const mine = await newDevice();
    await saveSubscription(s.store, "u1", mine.input);
    await saveSubscription(s.store, "u2", (await newDevice()).input);
    const out = await pushDeskWith(s.deps(s.okFetch, { onlyUserId: "u1" }), NOTE);
    expect(out.sent).toBe(1);
    expect(s.calls.map((c) => c.url)).toEqual([mine.endpoint]);
  });

  it("a removed admin's phone gets nothing and is dropped from the store", async () => {
    const s = await setup();
    const kept = await newDevice();
    await saveSubscription(s.store, "u1", kept.input);
    await saveSubscription(s.store, "gone", (await newDevice()).input);
    const out = await pushDeskWith(s.deps(s.okFetch, { currentAdmins: async () => new Set(["u1"]) }), NOTE);
    expect(out).toEqual({ status: "ok", devices: 1, sent: 1, failed: 0, removed: 0 });
    expect(s.calls.map((c) => c.url)).toEqual([kept.endpoint]);
    expect((await s.store.listAll()).map((r) => r.userId)).toEqual(["u1"]);
  });

  it("sends nothing when the admin list cannot be read", async () => {
    const s = await setup();
    await saveSubscription(s.store, "u1", (await newDevice()).input);
    const out = await pushDeskWith(
      s.deps(s.okFetch, { currentAdmins: async () => { throw new Error("db down"); } }),
      NOTE,
    );
    expect(out.status).toBe("error");
    expect(s.calls).toHaveLength(0);
    expect(await s.store.listAll()).toHaveLength(1);
  });
});

describe("payload never carries what a visitor typed", () => {
  it("drops email signs and phone numbers in any shape", () => {
    expect(scrub("Call jane@example.com at (818) 539-7969 or 8185397969", 160)).toBe("Call janeexample.com at or");
    expect(scrub("due in 14 min", 160)).toBe("due in 14 min");
  });

  it("keeps a desk path and turns anything else into /admin", () => {
    expect(safePath("/admin/leads/abc")).toBe("/admin/leads/abc");
    expect(safePath("https://evil.test/admin")).toBe("/admin");
    expect(safePath("/admin/../login")).toBe("/admin");
  });

  it("falls back to the app name when the title scrubs to nothing", () => {
    expect(buildPayload({ ...NOTE, title: "5551234567" }, "Test Desk").title).toBe("Test Desk");
  });

  it("notes use slugs and minutes only", () => {
    expect(caseWords("truck-accidents")).toBe("truck accidents");
    expect(caseWords("Jane Doe")).toBe("");
    expect(cityWords("los-angeles")).toBe("Los Angeles");
    expect(cityWords("<script>")).toBe("");
    expect(callBackWords(new Date("2026-12-14T10:00:00Z"), new Date("2026-12-14T10:20:00Z"))).toBe("Call back overdue by 5 min.");
    expect(leadNote({ id: "x", drafted: false, now: new Date() }).title).toBe("New lead");
    expect(leadNote({ id: "x", drafted: false, now: new Date() }).body).toBe("Call back due in 15 min.");
    expect(textNote({ leadId: "x" }).path).toBe("/admin/leads/x");
    expect(textNote({ leadId: "../x" }).path).toBe("/admin/leads");
    expect(slaNote({ count: 2, oldestMinutes: 23 }).title).toBe("2 leads are waiting");
  });
});

describe("subscriptions", () => {
  it("accepts only real push services over https", () => {
    expect(isPushServiceEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(isPushServiceEndpoint("https://abc.notify.windows.com/w/?token=1")).toBe(true);
    expect(isPushServiceEndpoint("http://fcm.googleapis.com/x")).toBe(false);
    expect(isPushServiceEndpoint("https://evil.test/fcm.googleapis.com")).toBe(false);
    expect(isPushServiceEndpoint("https://169.254.169.254/")).toBe(false);
  });

  it("checks key lengths and cleans the label", async () => {
    const d = await newDevice();
    expect(validateSubscription({ ...d.input, p256dh: "abc" })).toEqual({ ok: false, error: "keys" });
    const v = validateSubscription({ ...d.input, deviceLabel: "<b>iPhone</b>" });
    expect(v.ok && v.value.deviceLabel).toBe("biPhone/b");
  });

  it("an admin sees and removes only their own devices", async () => {
    const store = memoryDeviceStore();
    const a = await newDevice();
    const b = await newDevice();
    await saveSubscription(store, "u1", a.input);
    await saveSubscription(store, "u2", b.input);
    const mine = await listForUser(store, "u1");
    expect(mine).toHaveLength(1);
    expect(Object.keys(mine[0]).sort()).toEqual(["createdAt", "deviceLabel", "id", "lastError", "lastOkAt"]);
    expect(await removeOwn(store, "u1", await deviceId(b.endpoint))).toBe(false);
    expect(await removeOwn(store, "u1", mine[0].id)).toBe(true);
    expect(await store.listAll()).toHaveLength(1);
  });

  it("the R2 store keeps one file per endpoint and survives a bad file", async () => {
    const files = new Map<string, string>();
    const bucket: DeviceBucket = {
      async put(k, v) { files.set(k, v); },
      async get(k) { const v = files.get(k); return v === undefined ? null : { text: async () => v }; },
      async delete(k) { files.delete(k); },
      async list({ prefix }) { return { objects: [...files.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }; },
    };
    const store = r2DeviceStore(bucket);
    const d = await newDevice();
    await saveSubscription(store, "u1", d.input);
    await saveSubscription(store, "u1", { ...d.input, deviceLabel: "iPhone" });
    files.set("push-devices/ffffffffffffffffffffffffffffffff.json", "not json");
    const rows = await store.listAll();
    expect(rows).toHaveLength(1);
    expect(rows[0].deviceLabel).toBe("iPhone");
    await store.markError(rows[0].id, "http 500", new Date());
    expect((await store.listAll())[0].lastError).toBe("http 500");
  });
});
