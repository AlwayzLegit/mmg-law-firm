// node scripts/deploy/vapid-keys.mjs want        (prints on or off)
// node scripts/deploy/vapid-keys.mjs make <file> (writes a new key pair for `wrangler secret bulk`)
//
// OPS-495: the desk's phone alerts sign each alert with a VAPID key pair (RFC 8292). The pair is a
// Worker secret, made on the deploy runner and put straight onto the Worker, like BETTER_AUTH_SECRET:
// no person and no log ever sees the private half.
//
//   want   reads wrangler.jsonc for TARGET (staging: env.staging, production: the top level) and prints
//          "on" when that target's PUSH_ALERTS var is "on", else "off". A target whose alerts are off
//          needs no keys, so none are made for it.
//   make   writes {"VAPID_PUBLIC_KEY": ..., "VAPID_PRIVATE_KEY": ...} to <file> (mode 600): the public
//          half as a 65-byte P-256 point, the private half as its 32-byte scalar, both base64url, the
//          format src/lib/push/webpush.ts reads. Prints nothing.
//
// An existing pair is never replaced by the workflow: every phone that turned alerts on is tied to the
// public half, and a new pair would silence them all until each turns alerts on again.
//
// Node built-ins only, no install.
import { readFileSync, writeFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { pathToFileURL } from "node:url";

import { parseJsonc } from "./staging-isolation.mjs";

/** "on" when the target's PUSH_ALERTS var is "on" (any case), else "off". */
export function alertsFor(config, target) {
  const section = target === "staging" ? config?.env?.staging : target === "production" ? config : null;
  const value = String(section?.vars?.PUSH_ALERTS ?? "").trim().toLowerCase();
  return value === "on" ? "on" : "off";
}

const b64u = (bytes) => Buffer.from(bytes).toString("base64url");

/** A new pair as the Worker reads it. */
export async function makePair() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  return { VAPID_PUBLIC_KEY: b64u(pub), VAPID_PRIVATE_KEY: jwk.d };
}

async function main(argv) {
  const [mode, file] = argv;
  if (mode === "want") {
    const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
    process.stdout.write(`${alertsFor(config, process.env.TARGET ?? "")}\n`);
    return 0;
  }
  if (mode === "make" && file) {
    writeFileSync(file, JSON.stringify(await makePair()), { mode: 0o600 });
    return 0;
  }
  process.stderr.write("usage: vapid-keys.mjs want | make <file>\n");
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
