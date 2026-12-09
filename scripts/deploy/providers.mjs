// node scripts/deploy/providers.mjs
//
// OPS-367: which data, sign-in and file store a deploy's build uses, read from wrangler.jsonc for the target, so
// the build and the Worker can never disagree. Before this step the deploy workflow named staging's database by
// hand and refused any provider switch for production; the production switch is now one change to wrangler.jsonc
// (its top level gets the DB and MEDIA bindings and the three variables), reviewed and merged like any other.
//
//   TARGET=staging|production   the deploy's target (env.staging, or the top level for production)
//
// Writes to GITHUB_OUTPUT: data (d1 or empty), storage (r2 or empty), auth (better-auth or empty), d1_id, d1_name.
// Empty means the target still runs on Supabase. Refuses (exit 1) a config that cannot work:
//   DATA_PROVIDER d1 without a D1 binding DB that has a real database_id,
//   AUTH_PROVIDER better-auth without DATA_PROVIDER d1,
//   STORAGE_PROVIDER r2 without an R2 binding MEDIA,
//   any other value of the three variables,
//   production bound to staging's database or media bucket.
//
// Node built-ins only, no install. Prints names and ids, no secret.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { parseJsonc } from "./staging-isolation.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The providers of one target.
 * @returns {{ data: string, storage: string, auth: string, d1Id: string, d1Name: string, problems: string[] }}
 */
export function providersFor(config, target) {
  const problems = [];
  if (target !== "staging" && target !== "production") {
    return { data: "", storage: "", auth: "", d1Id: "", d1Name: "", problems: [`unknown target '${target}'`] };
  }
  const where = target === "staging" ? "env.staging" : "the top level";
  const section = target === "staging" ? config?.env?.staging : config;
  if (!section) return { data: "", storage: "", auth: "", d1Id: "", d1Name: "", problems: [`wrangler.jsonc has no ${where}`] };

  const vars = section.vars ?? {};
  const data = vars.DATA_PROVIDER ?? "";
  const auth = vars.AUTH_PROVIDER ?? "";
  const storage = vars.STORAGE_PROVIDER ?? "";
  if (!["", "d1"].includes(data)) problems.push(`${where} DATA_PROVIDER is '${data}', not d1 or unset`);
  if (!["", "better-auth"].includes(auth)) problems.push(`${where} AUTH_PROVIDER is '${auth}', not better-auth or unset`);
  if (!["", "r2"].includes(storage)) problems.push(`${where} STORAGE_PROVIDER is '${storage}', not r2 or unset`);

  const db = (section.d1_databases ?? []).find((d) => d.binding === "DB");
  const media = (section.r2_buckets ?? []).find((b) => b.binding === "MEDIA");
  if (data === "d1") {
    if (!db) problems.push(`${where} sets DATA_PROVIDER d1 but has no D1 binding DB`);
    else if (!UUID.test(String(db.database_id ?? ""))) problems.push(`${where} D1 binding DB has no real database_id`);
    else if (!db.database_name) problems.push(`${where} D1 binding DB has no database_name`);
  }
  if (auth === "better-auth" && data !== "d1") problems.push(`${where} sets AUTH_PROVIDER better-auth without DATA_PROVIDER d1`);
  if (storage === "r2" && !media?.bucket_name) problems.push(`${where} sets STORAGE_PROVIDER r2 but has no R2 binding MEDIA`);

  if (target === "production") {
    const staging = config?.env?.staging ?? {};
    const stagingDb = (staging.d1_databases ?? []).find((d) => d.binding === "DB");
    const stagingMedia = (staging.r2_buckets ?? []).find((b) => b.binding === "MEDIA");
    if (db && stagingDb && db.database_id === stagingDb.database_id) problems.push("production D1 binding DB is staging's database");
    if (media && stagingMedia && media.bucket_name === stagingMedia.bucket_name) problems.push("production R2 binding MEDIA is staging's bucket");
  }

  const useDb = data === "d1" && db;
  return {
    data,
    storage,
    auth,
    d1Id: useDb ? String(db.database_id) : "",
    d1Name: useDb ? String(db.database_name ?? "") : "",
    problems,
  };
}

function main() {
  const target = process.env.TARGET ?? "";
  const config = parseJsonc(readFileSync(process.env.WRANGLER_CONFIG ?? "wrangler.jsonc", "utf8"));
  const p = providersFor(config, target);
  if (p.problems.length) {
    for (const line of p.problems) console.log(`::error::providers: ${line}`);
    process.exit(1);
  }
  const say = (v) => v || "unset (Supabase)";
  console.log(`providers for ${target}: data ${say(p.data)}, auth ${say(p.auth)}, storage ${say(p.storage)}${p.d1Name ? `, D1 ${p.d1Name}` : ""}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `data=${p.data}\nstorage=${p.storage}\nauth=${p.auth}\nd1_id=${p.d1Id}\nd1_name=${p.d1Name}\n`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
