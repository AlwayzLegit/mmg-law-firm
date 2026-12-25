// node scripts/deploy/lead-inbox.mjs want   (prints on or off)
//
// The lead inbox signs each enquiry's Reply-To address with LEAD_INBOX_SECRET, a Worker secret
// made on the deploy runner and put straight onto the Worker, like BETTER_AUTH_SECRET: no person
// and no log ever sees it (docs/lead-replies.md).
//
//   want   reads wrangler.jsonc for TARGET (staging: env.staging, production: the top level) and
//          prints "on" when that target's LEAD_INBOX var is "on", else "off". A target whose
//          inbox is off needs no key, so none is made for it.
//
// An existing key is never replaced by the workflow: every Reply-To address already mailed out
// is signed with it, and a new key would send every later reply to the holding list.
//
// Node built-ins only, no install.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { parseJsonc } from "./staging-isolation.mjs";

/** "on" when the target's LEAD_INBOX var is "on" (any case), else "off". */
export function inboxFor(config, target) {
  const section = target === "staging" ? config?.env?.staging : target === "production" ? config : null;
  const value = String(section?.vars?.LEAD_INBOX ?? "").trim().toLowerCase();
  return value === "on" ? "on" : "off";
}

function main(argv) {
  if (argv[0] === "want") {
    const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
    process.stdout.write(`${inboxFor(config, process.env.TARGET ?? "")}\n`);
    return 0;
  }
  process.stderr.write("usage: lead-inbox.mjs want\n");
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
