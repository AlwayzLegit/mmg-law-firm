// node --test scripts/deploy/providers.test.mjs
// OPS-367: the build's providers come from wrangler.jsonc for the target, and a config that cannot work is refused.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { providersFor } from "./providers.mjs";
import { parseJsonc } from "./staging-isolation.mjs";

const STAGING_DB = { binding: "DB", database_name: "mmg-law-staging", database_id: "11111111-2222-4333-8444-555555555555" };
const PROD_DB = { binding: "DB", database_name: "mmg-law-production", database_id: "66666666-7777-4888-9999-000000000000" };
const FLIPPED = { DATA_PROVIDER: "d1", AUTH_PROVIDER: "better-auth", STORAGE_PROVIDER: "r2" };

const base = () => ({
  r2_buckets: [{ binding: "NEXT_INC_CACHE_R2_BUCKET", bucket_name: "mmg-law-firm-cache" }],
  vars: { NEXT_PUBLIC_SITE_URL: "https://www.mmg-lawfirm.com" },
  env: {
    staging: {
      d1_databases: [STAGING_DB],
      r2_buckets: [{ binding: "MEDIA", bucket_name: "mmg-law-media-staging" }],
      vars: { ...FLIPPED },
    },
  },
});

test("the repository's wrangler.jsonc: staging on D1, production as the file says, and no problem", () => {
  const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
  const s = providersFor(config, "staging");
  assert.deepEqual(s.problems, []);
  assert.equal(s.data, "d1");
  assert.equal(s.d1Name, "mmg-law-staging");
  assert.equal(s.d1Id, "ff1cc3aa-4c6e-44b2-9a8a-3a1adb7d78ef");
  assert.deepEqual(providersFor(config, "production").problems, []);
});

test("production unset: every output is empty (Supabase)", () => {
  assert.deepEqual(providersFor(base(), "production"), { data: "", storage: "", auth: "", d1Id: "", d1Name: "", problems: [] });
});

test("production flipped with its own database and bucket gives d1, r2, better-auth and its database", () => {
  const c = base();
  c.d1_databases = [PROD_DB];
  c.r2_buckets.push({ binding: "MEDIA", bucket_name: "mmg-law-media" });
  Object.assign(c.vars, FLIPPED);
  assert.deepEqual(providersFor(c, "production"), {
    data: "d1",
    storage: "r2",
    auth: "better-auth",
    d1Id: PROD_DB.database_id,
    d1Name: "mmg-law-production",
    problems: [],
  });
});

test("a switch without its binding, or better-auth without d1, is refused", () => {
  const c = base();
  Object.assign(c.vars, FLIPPED);
  assert.deepEqual(providersFor(c, "production").problems, [
    "the top level sets DATA_PROVIDER d1 but has no D1 binding DB",
    "the top level sets STORAGE_PROVIDER r2 but has no R2 binding MEDIA",
  ]);
  const a = base();
  a.vars.AUTH_PROVIDER = "better-auth";
  assert.deepEqual(providersFor(a, "production").problems, ["the top level sets AUTH_PROVIDER better-auth without DATA_PROVIDER d1"]);
  const n = base();
  n.d1_databases = [{ ...PROD_DB, database_id: "replace-me" }];
  n.vars.DATA_PROVIDER = "d1";
  assert.deepEqual(providersFor(n, "production").problems, ["the top level D1 binding DB has no real database_id"]);
  const v = base();
  v.vars.DATA_PROVIDER = "supabase";
  assert.match(providersFor(v, "production").problems[0], /DATA_PROVIDER is 'supabase'/);
});

test("production bound to staging's database or bucket is refused", () => {
  const c = base();
  c.d1_databases = [{ ...STAGING_DB }];
  c.r2_buckets.push({ binding: "MEDIA", bucket_name: "mmg-law-media-staging" });
  Object.assign(c.vars, FLIPPED);
  assert.deepEqual(providersFor(c, "production").problems, [
    "production D1 binding DB is staging's database",
    "production R2 binding MEDIA is staging's bucket",
  ]);
});

test("an unknown target is refused", () => {
  assert.deepEqual(providersFor(base(), "preview").problems, ["unknown target 'preview'"]);
});
