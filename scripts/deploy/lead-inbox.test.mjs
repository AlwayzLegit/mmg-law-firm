// node --test scripts/deploy/lead-inbox.test.mjs
// The inbox signing key is wanted only where wrangler.jsonc turns the inbox on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { inboxFor } from "./lead-inbox.mjs";
import { parseJsonc } from "./staging-isolation.mjs";

test("the key follows each target's own LEAD_INBOX var", () => {
  const config = { vars: {}, env: { staging: { vars: { LEAD_INBOX: "on" } } } };
  assert.equal(inboxFor(config, "staging"), "on");
  assert.equal(inboxFor(config, "production"), "off");
  assert.equal(inboxFor({ vars: { LEAD_INBOX: " ON " } }, "production"), "on");
  assert.equal(inboxFor({ vars: { LEAD_INBOX: "1" } }, "production"), "off");
  assert.equal(inboxFor(config, "elsewhere"), "off");
});

test("the real wrangler.jsonc: on for staging, off for production", () => {
  const config = parseJsonc(readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(inboxFor(config, "staging"), "on");
  assert.equal(inboxFor(config, "production"), "off");
});
