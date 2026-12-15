// Web Push with WebCrypto only, so it runs on a Worker with no new dependency. Copied unchanged from
// JetNine (OPS-473) for MMG Law (OPS-495). Nothing in this file knows which site it runs on: another
// client site can copy src/lib/push/ as it is and give its own VAPID subject.
//
// Standards: IETF RFC 8030 (Web Push protocol), RFC 8291 (message encryption, aes128gcm, one
// record) and RFC 8292 (VAPID, an ES256 JWT in the Authorization header). A payload is encrypted
// to the one device it is for; the push service (Google, Apple, Mozilla, Microsoft) carries
// ciphertext only. The VAPID private key is a Worker secret and never leaves this module's caller.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64uToBytes(s: string): Uint8Array {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64u(b: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// WebCrypto wants a plain ArrayBuffer-backed view; this keeps the types honest.
function buf(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

/** An ECDSA or ECDH P-256 private key from the raw 32-byte scalar and the raw 65-byte public point. */
async function importPrivate(d: Uint8Array, publicRaw: Uint8Array, algo: "ECDH" | "ECDSA"): Promise<CryptoKey> {
  if (publicRaw.length !== 65 || publicRaw[0] !== 4) throw new Error("public key must be a 65-byte uncompressed point");
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    d: bytesToB64u(d),
    x: bytesToB64u(publicRaw.slice(1, 33)),
    y: bytesToB64u(publicRaw.slice(33, 65)),
    ext: true,
  };
  return crypto.subtle.importKey("jwk", jwk, { name: algo, namedCurve: "P-256" }, true, algo === "ECDH" ? ["deriveBits"] : ["sign"]);
}

async function importPublic(raw: Uint8Array, algo: "ECDH" | "ECDSA"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", buf(raw), { name: algo, namedCurve: "P-256" }, true, algo === "ECDH" ? [] : ["verify"]);
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(info) }, key, bytes * 8);
  return new Uint8Array(bits);
}

export type PushKeys = { p256dh: string; auth: string };

export type EncryptOptions = {
  /** Fixed values for a test vector only. Real sends leave both out. */
  salt?: Uint8Array;
  serverPrivateRaw?: Uint8Array;
  serverPublicRaw?: Uint8Array;
};

export const RECORD_SIZE = 4096;
/** One record: 86 bytes of header and tag overhead, 1 byte of padding delimiter. */
export const MAX_PAYLOAD_BYTES = RECORD_SIZE - 17 - 1;

/** RFC 8291: encrypts one message for one subscription. Returns the full aes128gcm request body. */
export async function encryptPayload(payload: Uint8Array, keys: PushKeys, opts: EncryptOptions = {}): Promise<Uint8Array> {
  if (payload.length > MAX_PAYLOAD_BYTES) throw new Error("payload too large");
  const uaPublic = b64uToBytes(keys.p256dh);
  const authSecret = b64uToBytes(keys.auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error("bad subscription keys");

  let serverPublic: Uint8Array;
  let serverPrivate: CryptoKey;
  if (opts.serverPrivateRaw && opts.serverPublicRaw) {
    serverPublic = opts.serverPublicRaw;
    serverPrivate = await importPrivate(opts.serverPrivateRaw, serverPublic, "ECDH");
  } else {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    serverPrivate = pair.privateKey;
  }
  const uaKey = await importPublic(uaPublic, "ECDH");
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, serverPrivate, 256));

  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, serverPublic);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const record = concat(payload, new Uint8Array([2])); // 0x02: the last (and only) record
  const aes = await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(nonce) }, aes, buf(record)));

  const header = new Uint8Array(21 + serverPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = serverPublic.length;
  header.set(serverPublic, 21);
  return concat(header, ct);
}

/** Decrypts a body made by encryptPayload. Only the tests and the staging selftest use it. */
export async function decryptPayload(
  body: Uint8Array,
  uaPrivateRaw: Uint8Array,
  uaPublicRaw: Uint8Array,
  authSecret: Uint8Array,
): Promise<Uint8Array> {
  const salt = body.slice(0, 16);
  const idLen = body[20];
  const serverPublic = body.slice(21, 21 + idLen);
  const ct = body.slice(21 + idLen);
  const uaPrivate = await importPrivate(uaPrivateRaw, uaPublicRaw, "ECDH");
  const serverKey = await importPublic(serverPublic, "ECDH");
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, uaPrivate, 256));
  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublicRaw, serverPublic);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(nonce) }, aes, buf(ct)));
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end--;
  if (end === 0 || plain[end - 1] !== 2) throw new Error("bad record padding");
  return plain.slice(0, end - 1);
}

export type VapidKeys = { publicKey: string; privateKey: string; subject?: string };

/** RFC 8292: the Authorization header value for one push service origin. exp is at most 12 hours out. */
export async function vapidAuthHeader(endpoint: string, vapid: VapidKeys, now: Date = new Date(), ttlSeconds = 12 * 3600): Promise<string> {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(now.getTime() / 1000) + Math.min(ttlSeconds, 12 * 3600);
  const head = bytesToB64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = bytesToB64u(enc.encode(JSON.stringify({ aud, exp, sub: vapid.subject ?? "mailto:push@invalid" })));
  const signing = `${head}.${claims}`;
  const key = await importPrivate(b64uToBytes(vapid.privateKey), b64uToBytes(vapid.publicKey), "ECDSA");
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(signing)));
  return `vapid t=${signing}.${bytesToB64u(sig)}, k=${vapid.publicKey}`;
}

/** True when the JWT in a vapid header verifies with the public key and has the right audience. */
export async function verifyVapidHeader(header: string, endpoint: string, publicKey: string, now: Date = new Date()): Promise<boolean> {
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  if (!m || m[4] !== publicKey) return false;
  try {
    const claims = JSON.parse(dec.decode(b64uToBytes(m[2]))) as { aud?: string; exp?: number };
    if (claims.aud !== new URL(endpoint).origin) return false;
    if (typeof claims.exp !== "number" || claims.exp * 1000 < now.getTime() || claims.exp * 1000 > now.getTime() + 12 * 3600_000 + 1000) return false;
    const key = await importPublic(b64uToBytes(publicKey), "ECDSA");
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, buf(b64uToBytes(m[3])), enc.encode(`${m[1]}.${m[2]}`));
  } catch {
    return false;
  }
}

/** A new VAPID key pair as base64url strings (public: 65-byte point, private: 32-byte scalar). For a one-off script. */
export async function generateVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicKey: bytesToB64u(pub), privateKey: jwk.d as string };
}
