import assert from "node:assert/strict";
import { test } from "vitest";
import {
  b64uToBytes,
  bytesToB64u,
  decryptPayload,
  encryptPayload,
  generateVapidKeys,
  vapidAuthHeader,
  verifyVapidHeader,
} from "./webpush";

// RFC 8291 Appendix A: the worked example, with its fixed keys, secret and salt.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

test("RFC 8291 Appendix A: fixed keys and salt give the exact ciphertext", async () => {
  const body = await encryptPayload(
    new TextEncoder().encode(RFC.plaintext),
    { p256dh: RFC.uaPublic, auth: RFC.auth },
    { salt: b64uToBytes(RFC.salt), serverPrivateRaw: b64uToBytes(RFC.asPrivate), serverPublicRaw: b64uToBytes(RFC.asPublic) },
  );
  assert.equal(bytesToB64u(body), RFC.body);
});

test("a real send round-trips: encrypt to a device key, decrypt with it", async () => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const uaPrivate = b64uToBytes(((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d as string);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const msg = JSON.stringify({ title: "New quote", body: "LAX to TEB, 4 passengers" });
  const body = await encryptPayload(new TextEncoder().encode(msg), { p256dh: bytesToB64u(uaPublic), auth: bytesToB64u(auth) });
  assert.ok(body.length <= 4096 + 86);
  const plain = await decryptPayload(body, uaPrivate, uaPublic, auth);
  assert.equal(new TextDecoder().decode(plain), msg);
  // Two sends of the same text differ (fresh salt and key).
  const again = await encryptPayload(new TextEncoder().encode(msg), { p256dh: bytesToB64u(uaPublic), auth: bytesToB64u(auth) });
  assert.notEqual(bytesToB64u(body), bytesToB64u(again));
});

test("a payload over one record is refused", async () => {
  await assert.rejects(
    encryptPayload(new Uint8Array(4100), { p256dh: RFC.uaPublic, auth: RFC.auth }),
    /payload too large/,
  );
});

test("bad subscription keys are refused", async () => {
  await assert.rejects(encryptPayload(new Uint8Array(3), { p256dh: "AAAA", auth: RFC.auth }), /bad subscription keys/);
});

test("a VAPID header verifies with the public key, and a tampered one does not", async () => {
  const keys = await generateVapidKeys();
  const endpoint = "https://fcm.googleapis.com/fcm/send/abc";
  const now = new Date("2026-11-30T05:00:00Z");
  const header = await vapidAuthHeader(endpoint, keys, now);
  assert.ok(header.startsWith("vapid t="));
  assert.equal(await verifyVapidHeader(header, endpoint, keys.publicKey, now), true);

  const [t] = /t=([\w.-]+)/.exec(header)!.slice(1);
  const parts = t.split(".");
  const claims = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.ok(claims.exp - Math.floor(now.getTime() / 1000) <= 12 * 3600);

  const forged = Buffer.from(JSON.stringify({ ...claims, aud: "https://evil.example" })).toString("base64url");
  const tampered = header.replace(parts[1], forged);
  assert.equal(await verifyVapidHeader(tampered, endpoint, keys.publicKey, now), false);
  // Another origin's endpoint, another key, and an expired token all fail.
  assert.equal(await verifyVapidHeader(header, "https://web.push.apple.com/x", keys.publicKey, now), false);
  const other = await generateVapidKeys();
  assert.equal(await verifyVapidHeader(header, endpoint, other.publicKey, now), false);
  assert.equal(await verifyVapidHeader(header, endpoint, keys.publicKey, new Date("2026-12-02T00:00:00Z")), false);
});
