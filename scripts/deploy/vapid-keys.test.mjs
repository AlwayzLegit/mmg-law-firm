// node --test scripts/deploy/vapid-keys.test.mjs
// OPS-495: keys are wanted only where wrangler.jsonc turns alerts on, and a made pair has the shape webpush.ts reads.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import test from "node:test";

import { parseJsonc } from "./staging-isolation.mjs";
import { alertsFor, makePair } from "./vapid-keys.mjs";

test("alerts follow each target's own PUSH_ALERTS var", () => {
  const config = { vars: {}, env: { staging: { vars: { PUSH_ALERTS: "on" } } } };
  assert.equal(alertsFor(config, "staging"), "on");
  assert.equal(alertsFor(config, "production"), "off");
  assert.equal(alertsFor({ vars: { PUSH_ALERTS: " ON " } }, "production"), "on");
  assert.equal(alertsFor({ vars: { PUSH_ALERTS: "1" } }, "production"), "off");
  assert.equal(alertsFor(config, "elsewhere"), "off");
});

test("the real wrangler.jsonc: alerts on for staging and, since the go-live change, production", () => {
  const config = parseJsonc(readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(alertsFor(config, "staging"), "on");
  assert.equal(alertsFor(config, "production"), "on");
});

test("a made pair is a 65-byte point and a 32-byte scalar that sign and verify together", async () => {
  const pair = await makePair();
  const pub = Buffer.from(pair.VAPID_PUBLIC_KEY, "base64url");
  const d = Buffer.from(pair.VAPID_PRIVATE_KEY, "base64url");
  assert.equal(pub.length, 65);
  assert.equal(pub[0], 4);
  assert.equal(d.length, 32);
  const jwk = { kty: "EC", crv: "P-256", d: pair.VAPID_PRIVATE_KEY, x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)), ext: true };
  const priv = await webcrypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const pubKey = await webcrypto.subtle.importKey("raw", pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const data = new TextEncoder().encode("vapid");
  const sig = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, data);
  assert.ok(await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pubKey, sig, data));
  const other = await makePair();
  assert.notEqual(other.VAPID_PRIVATE_KEY, pair.VAPID_PRIVATE_KEY);
});

function b64(bytes) {
  return Buffer.from(bytes).toString("base64url");
}
