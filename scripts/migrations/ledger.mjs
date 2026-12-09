// Audit MMG-M17: a ledger of which D1 migration carries each Postgres one.
// migrations/d1/0001_schema.sql is a hand port of supabase/migrations 0001 to
// 0040. Any Postgres migration added after that must name its D1 counterpart in
// d1-ledger.json (under "after"), or null with a reason, so a schema change
// cannot reach one database and silently miss the other at the cutover.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, "..", "..");

/** Returns a list of problems; empty means the ledger is complete. */
export function checkLedger({ pgFiles, d1Files, ledger }) {
  const problems = [];
  const d1 = new Set(d1Files);
  if (!d1.has(ledger.portedInto)) {
    problems.push(`ledger: ${ledger.portedInto} is not in migrations/d1`);
  }
  const after = ledger.after ?? {};
  const reasons = ledger.reasons ?? {};
  for (const file of pgFiles) {
    if (!file.endsWith(".sql")) continue;
    const number = file.slice(0, 4);
    if (number <= ledger.portedThrough) continue;
    if (!(file in after)) {
      problems.push(
        `${file}: new Postgres migration with no D1 entry in scripts/migrations/d1-ledger.json`,
      );
      continue;
    }
    const target = after[file];
    if (target === null) {
      if (!reasons[file]) problems.push(`${file}: marked as needing nothing in D1 but gives no reason`);
    } else if (!d1.has(target)) {
      problems.push(`${file}: names ${target}, which is not in migrations/d1`);
    }
  }
  for (const file of Object.keys(after)) {
    if (!pgFiles.includes(file)) problems.push(`ledger: ${file} is not in supabase/migrations`);
  }
  return problems;
}

export function readRepo(root = ROOT) {
  return {
    pgFiles: readdirSync(join(root, "supabase", "migrations")).sort(),
    d1Files: readdirSync(join(root, "migrations", "d1")).sort(),
    ledger: JSON.parse(readFileSync(join(here, "d1-ledger.json"), "utf8")),
  };
}
