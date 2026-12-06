// node scripts/deploy/staging-isolation.mjs
//
// Audit MMG-17: staging used the production database, and unmerged branches
// were deployed to it. This step of cloudflare-deploy-target.yml decides, for
// one deploy, whether the staging Worker may still be handed the production
// data keys (the Supabase URL, anon key and service-role key).
//
// Two inputs decide it:
//
//   STAGING_ISOLATED   a repository (or cloudflare-staging environment)
//                      variable the owner sets to 1 once staging has its own
//                      database and media bucket. Unset: staging still shares
//                      production data, as before.
//   wrangler.jsonc     env.staging must really name its own D1 database and
//                      media bucket and switch all three providers
//                      (DATA_PROVIDER=d1, AUTH_PROVIDER=better-auth,
//                      STORAGE_PROVIDER=r2). The variable alone is not believed.
//
// Outcomes:
//
//   production                          keys handed over, nothing changes.
//   staging, isolated (both true)       keys withheld from the build and the
//                                       Worker, and removed from the Worker.
//   staging, not isolated, from main    keys handed over (as before), a warning.
//   staging, not isolated, from a       refused: unmerged code must not run
//   branch other than main              with the production service-role key.
//
// Node built-ins only, no install. Prints no secret and reads none.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MAIN_REF = "refs/heads/main";

/** The production data keys staging must not hold once it is isolated. */
export const PRODUCTION_DATA_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
];

/** wrangler.jsonc allows comments: the same stripping as src/lib/cron/schedules.test.ts. */
export function parseJsonc(text) {
  return JSON.parse(text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Does env.staging of the app's wrangler config have data of its own?
 * Returns the reasons it does not; an empty list means yes.
 */
export function stagingSharesProduction(config) {
  const reasons = [];
  const staging = config?.env?.staging;
  if (!staging) return ["wrangler.jsonc has no env.staging"];

  const vars = staging.vars ?? {};
  if (vars.DATA_PROVIDER !== "d1") reasons.push("env.staging.vars.DATA_PROVIDER is not d1");
  if (vars.AUTH_PROVIDER !== "better-auth") reasons.push("env.staging.vars.AUTH_PROVIDER is not better-auth");
  if (vars.STORAGE_PROVIDER !== "r2") reasons.push("env.staging.vars.STORAGE_PROVIDER is not r2");

  const productionDbIds = new Set((config.d1_databases ?? []).map((d) => d.database_id));
  const db = (staging.d1_databases ?? []).find((d) => d.binding === "DB");
  if (!db) reasons.push("env.staging has no D1 binding DB");
  else if (!UUID.test(String(db.database_id ?? ""))) reasons.push("env.staging D1 binding DB has no real database_id");
  else if (productionDbIds.has(db.database_id)) reasons.push("env.staging D1 binding DB is the production database");

  const productionBuckets = new Set((config.r2_buckets ?? []).map((b) => b.bucket_name));
  const media = (staging.r2_buckets ?? []).find((b) => b.binding === "MEDIA");
  if (!media) reasons.push("env.staging has no R2 binding MEDIA");
  else if (!media.bucket_name) reasons.push("env.staging R2 binding MEDIA has no bucket_name");
  else if (productionBuckets.has(media.bucket_name)) reasons.push("env.staging R2 binding MEDIA is a production bucket");

  return reasons;
}

/**
 * The decision for one deploy.
 * @returns {{ withhold: boolean, error: string | null, lines: string[] }}
 */
export function decide({ target, isolatedVar, ref, config }) {
  if (target === "production") {
    return { withhold: false, error: null, lines: ["staging isolation: not a staging deploy"] };
  }
  if (target !== "staging") {
    return { withhold: false, error: `unknown target '${target}'`, lines: [] };
  }
  const fromMain = ref === MAIN_REF;
  const wanted = isolatedVar === "1";
  const reasons = stagingSharesProduction(config);

  if (wanted && reasons.length === 0) {
    return {
      withhold: true,
      error: null,
      lines: ["staging isolation: on. The production data keys are withheld from this build and Worker."],
    };
  }

  const why = wanted
    ? `STAGING_ISOLATED is 1 but wrangler.jsonc does not give staging its own data (${reasons.join("; ")})`
    : "STAGING_ISOLATED is not 1";
  if (!fromMain) {
    return {
      withhold: false,
      error: `staging still shares production data (${why}), so only main may be deployed to it. Merge first, or isolate staging (DEPLOY.md, "Staging isolation").`,
      lines: [],
    };
  }
  return {
    withhold: false,
    error: null,
    lines: [
      `::warning::staging isolation: off (${why}). Staging still holds the production data keys; see DEPLOY.md, "Staging isolation".`,
    ],
  };
}

function main() {
  const config = parseJsonc(readFileSync(process.env.WRANGLER_CONFIG ?? "wrangler.jsonc", "utf8"));
  const result = decide({
    target: process.env.TARGET ?? "",
    isolatedVar: process.env.STAGING_ISOLATED ?? "",
    ref: process.env.GITHUB_REF ?? "",
    config,
  });
  for (const line of result.lines) console.log(line);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `withhold=${result.withhold ? "1" : "0"}\n`);
  }
  if (result.error) {
    console.log(`::error::${result.error}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
