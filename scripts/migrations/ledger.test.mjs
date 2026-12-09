// Run: node --test scripts/migrations/ledger.test.mjs (audit MMG-M17).
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkLedger, readRepo } from "./ledger.mjs";

const base = {
  d1Files: ["0001_schema.sql", "0002_auth.sql"],
  ledger: { portedThrough: "0040", portedInto: "0001_schema.sql", after: {}, reasons: {} },
};

test("the repository's ledger is complete", () => {
  assert.deepEqual(checkLedger(readRepo()), []);
});

test("migrations up to the port need no entry", () => {
  assert.deepEqual(checkLedger({ ...base, pgFiles: ["0001_init.sql", "0040_error_counts.sql"] }), []);
});

test("a new Postgres migration with no D1 entry fails", () => {
  const problems = checkLedger({ ...base, pgFiles: ["0040_error_counts.sql", "0041_new_column.sql"] });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^0041_new_column\.sql: new Postgres migration with no D1 entry/);
});

test("an entry must name a D1 file that exists, or give a reason for null", () => {
  const pgFiles = ["0041_a.sql", "0042_b.sql", "0043_c.sql"];
  const ledger = {
    ...base.ledger,
    after: { "0041_a.sql": "0003_a.sql", "0042_b.sql": null, "0043_c.sql": null },
    reasons: { "0043_c.sql": "grants only, D1 has no roles" },
  };
  assert.deepEqual(checkLedger({ ...base, pgFiles, ledger }), [
    "0041_a.sql: names 0003_a.sql, which is not in migrations/d1",
    "0042_b.sql: marked as needing nothing in D1 but gives no reason",
  ]);
  const fixed = { ...ledger, after: { ...ledger.after, "0041_a.sql": "0002_auth.sql" }, reasons: { ...ledger.reasons, "0042_b.sql": "seed text only" } };
  assert.deepEqual(checkLedger({ ...base, pgFiles, ledger: fixed }), []);
});

test("a ledger entry for a file that does not exist fails", () => {
  const ledger = { ...base.ledger, after: { "0099_gone.sql": "0002_auth.sql" } };
  assert.deepEqual(checkLedger({ ...base, pgFiles: [], ledger }), [
    "ledger: 0099_gone.sql is not in supabase/migrations",
  ]);
});
