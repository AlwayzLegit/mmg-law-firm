// node --test scripts/deploy/staging-isolation.test.mjs
// Audit MMG-17: which staging deploys may hold the production data keys.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { MAIN_REF, PRODUCTION_DATA_KEYS, decide, parseJsonc, stagingSharesProduction } from "./staging-isolation.mjs";

const BRANCH = "refs/heads/crew/OPS-000-something";

const shared = {
  r2_buckets: [{ binding: "NEXT_INC_CACHE_R2_BUCKET", bucket_name: "mmg-law-firm-cache" }],
  env: {
    staging: {
      r2_buckets: [{ binding: "NEXT_INC_CACHE_R2_BUCKET", bucket_name: "mmg-law-firm-cache-staging" }],
      vars: { NEXT_PUBLIC_SITE_URL: "https://staging.mmg-lawfirm.com" },
    },
  },
};

const isolated = {
  r2_buckets: [{ binding: "NEXT_INC_CACHE_R2_BUCKET", bucket_name: "mmg-law-firm-cache" }],
  env: {
    staging: {
      r2_buckets: [
        { binding: "NEXT_INC_CACHE_R2_BUCKET", bucket_name: "mmg-law-firm-cache-staging" },
        { binding: "MEDIA", bucket_name: "mmg-law-media-staging" },
      ],
      d1_databases: [{ binding: "DB", database_name: "mmg-law-staging", database_id: "11111111-2222-4333-8444-555555555555" }],
      vars: { DATA_PROVIDER: "d1", AUTH_PROVIDER: "better-auth", STORAGE_PROVIDER: "r2" },
    },
  },
};

test("production is never touched", () => {
  for (const config of [shared, isolated]) {
    for (const isolatedVar of ["", "1"]) {
      const r = decide({ target: "production", isolatedVar, ref: MAIN_REF, config });
      assert.equal(r.withhold, false);
      assert.equal(r.error, null);
    }
  }
});

test("an unknown target is refused", () => {
  assert.match(decide({ target: "prod", isolatedVar: "1", ref: MAIN_REF, config: isolated }).error, /unknown target/);
});

test("shared staging from main deploys as before, with a warning", () => {
  const r = decide({ target: "staging", isolatedVar: "", ref: MAIN_REF, config: shared });
  assert.equal(r.withhold, false);
  assert.equal(r.error, null);
  assert.match(r.lines.join("\n"), /::warning::staging isolation: off/);
});

test("shared staging refuses a branch that is not main", () => {
  const r = decide({ target: "staging", isolatedVar: "", ref: BRANCH, config: shared });
  assert.equal(r.withhold, false);
  assert.match(r.error, /only main may be deployed/);
});

test("the variable alone is not believed: the config must name staging's own data", () => {
  const main = decide({ target: "staging", isolatedVar: "1", ref: MAIN_REF, config: shared });
  assert.equal(main.withhold, false, "keys are still handed over, so a main deploy does not break");
  assert.equal(main.error, null);
  assert.match(main.lines.join("\n"), /STAGING_ISOLATED is 1 but wrangler\.jsonc does not give staging its own data/);
  const branch = decide({ target: "staging", isolatedVar: "1", ref: BRANCH, config: shared });
  assert.match(branch.error, /only main may be deployed/);
});

test("the config alone is not enough either: the owner's variable turns it on", () => {
  const r = decide({ target: "staging", isolatedVar: "", ref: MAIN_REF, config: isolated });
  assert.equal(r.withhold, false);
  assert.equal(decide({ target: "staging", isolatedVar: "true", ref: MAIN_REF, config: isolated }).withhold, false);
});

test("isolated staging withholds the keys, from main and from a branch", () => {
  for (const ref of [MAIN_REF, BRANCH]) {
    const r = decide({ target: "staging", isolatedVar: "1", ref, config: isolated });
    assert.equal(r.withhold, true, ref);
    assert.equal(r.error, null, ref);
  }
});

test("each missing piece is named", () => {
  assert.deepEqual(stagingSharesProduction(isolated), []);
  assert.deepEqual(stagingSharesProduction({}), ["wrangler.jsonc has no env.staging"]);
  const copy = () => structuredClone(isolated);

  let c = copy();
  delete c.env.staging.vars.AUTH_PROVIDER;
  assert.deepEqual(stagingSharesProduction(c), ["env.staging.vars.AUTH_PROVIDER is not better-auth"]);

  c = copy();
  c.env.staging.vars.STORAGE_PROVIDER = "supabase";
  assert.deepEqual(stagingSharesProduction(c), ["env.staging.vars.STORAGE_PROVIDER is not r2"]);

  c = copy();
  c.env.staging.d1_databases[0].database_id = "REPLACE_WITH_STAGING_D1_ID";
  assert.deepEqual(stagingSharesProduction(c), ["env.staging D1 binding DB has no real database_id"]);

  c = copy();
  c.d1_databases = [{ binding: "DB", database_id: c.env.staging.d1_databases[0].database_id }];
  assert.deepEqual(stagingSharesProduction(c), ["env.staging D1 binding DB is the production database"]);

  c = copy();
  c.r2_buckets.push({ binding: "MEDIA", bucket_name: "mmg-law-media-staging" });
  assert.deepEqual(stagingSharesProduction(c), ["env.staging R2 binding MEDIA is a production bucket"]);

  c = copy();
  c.env.staging.r2_buckets.pop();
  assert.deepEqual(stagingSharesProduction(c), ["env.staging has no R2 binding MEDIA"]);
});

test("the real wrangler.jsonc parses, and the answer for it is one of the two known states", () => {
  const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
  const reasons = stagingSharesProduction(config);
  // Before OPS-467 merges staging has no D1 of its own; after it, no reason is left.
  assert.ok(Array.isArray(reasons));
  if (reasons.length > 0) assert.ok(reasons.includes("env.staging has no D1 binding DB"), reasons.join("; "));
  // Production (the top level) must never be switched by this file.
  assert.equal(config.vars?.DATA_PROVIDER, undefined);
});

test("the deploy workflow withholds exactly the listed keys", () => {
  const target = readFileSync(".github/workflows/cloudflare-deploy-target.yml", "utf8");
  assert.match(target, /- name: Staging isolation\n\s+id: isolation\n/);
  assert.match(target, /run: node scripts\/deploy\/staging-isolation\.mjs/);
  for (const key of PRODUCTION_DATA_KEYS) {
    // Every place the secret is read is behind the step's answer.
    const reads = target.split("\n").filter((l) => l.includes(`secrets.${key} `) || l.includes(`secrets.${key}}`));
    assert.ok(reads.length > 0, key);
    for (const line of reads) {
      assert.ok(line.includes(`steps.isolation.outputs.withhold != '1' && secrets.${key} || ''`), line.trim());
    }
  }
});

test("a hand run for staging from a branch needs the owner's variable", () => {
  const caller = readFileSync(".github/workflows/cloudflare-deploy.yml", "utf8");
  const gate = "(github.ref == 'refs/heads/main' || vars.STAGING_ISOLATED == '1')";
  const ifs = caller.split("\n").filter((l) => /^ {4}if:/.test(l));
  // Every job condition that names a staging target by hand carries the gate, or is the refusal itself.
  const staging = ifs.filter((l) => /inputs\.target == '(staging|front-staging)'/.test(l));
  assert.equal(staging.length, 3);
  for (const line of staging) {
    assert.ok(line.includes(gate) || line.includes("github.ref != 'refs/heads/main' && vars.STAGING_ISOLATED != '1'"), line.trim());
  }
});
