// Tests for the staging copy tool (OPS-466). Run with: node --test scripts/staging-copy/copy.test.mjs
// Fixtures only: a made-up export, an in-memory SQLite built from the real migrations/d1 files, and fake R2 calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  CopyError,
  D1_MAX_COMPOUND,
  EXPECTED_TABLES,
  GENERATED_COLUMNS,
  MODES,
  PRODUCTION_BUCKET,
  PRODUCTION_DB,
  SCHEMA_FILES,
  STAGING_BUCKET,
  STAGING_DB,
  TARGETS,
  contentTypeOf,
  d1Cause,
  encodeValue,
  generatedColumnsOf,
  loadOrder,
  MASKED_TABLES,
  maskRow,
  packStatements,
  getWithRetry,
  pkQuery,
  r2KeyOf,
  realDeps,
  run,
  scrubTail,
  sqlLiteral,
  upsertStatement,
  withoutSecrets,
} from "./copy.mjs";
import { buildFixtureExport } from "./fixture.mjs";

const migration = (n) => readFileSync(new URL(`../../migrations/d1/${n}`, import.meta.url), "utf8");

/** In-memory D1 with the real schema (and the auth tables unless told not to). */
function memoryD1({ auth = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(migration("0001_schema.sql"));
  if (auth) db.exec(migration("0002_auth.sql"));
  return db;
}

/** deps for run(): the export is read from the fixture dir, D1 is the in-memory database, R2 is a Map. */
function makeDeps({ root, db, r2 = new Map(), dir = mkdtempSync(join(tmpdir(), "copy-test-")), log = [] } = {}) {
  const calls = { d1Files: 0, r2Puts: 0, waits: [] };
  return {
    calls,
    r2,
    log,
    deps: {
      dir,
      now: () => new Date("2026-11-29T12:00:00Z"),
      log: (l) => log.push(l),
      sleep: async (ms) => {
        calls.waits.push(ms);
      },
      getObject: (key, file) => {
        const src = join(root, key);
        if (!existsSync(src)) return { ok: false, notFound: true };
        writeFileSync(file, readFileSync(src));
        return { ok: true };
      },
      d1Query: (sql) => {
        try {
          // D1 refuses a compound SELECT with more than 5 terms (measured on mmg-law-staging, 2026-12-06); node:sqlite does not.
          if ((sql.match(/ UNION ALL /g)?.length ?? 0) + 1 > D1_MAX_COMPOUND) throw new Error("too many terms in compound SELECT: SQLITE_ERROR");
          return { ok: true, rows: db.prepare(sql).all() };
        } catch {
          return { ok: false };
        }
      },
      d1File: (file) => {
        calls.d1Files++;
        try {
          db.exec(readFileSync(file, "utf8"));
          return { ok: true };
        } catch (e) {
          return { ok: false, cause: d1Cause(e?.message, 1) };
        }
      },
      r2Put: (key, file, type) => {
        calls.r2Puts++;
        r2.set(key, { body: readFileSync(file), type });
        return { ok: true };
      },
      r2Get: (key, file) => {
        if (!r2.has(key)) return { ok: false };
        writeFileSync(file, r2.get(key).body);
        return { ok: true };
      },
      untar: (file, to) => ({ ok: spawnSync("tar", ["-xzf", file, "-C", to]).status === 0 }),
    },
  };
}

const count = (db, t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

test("value mapping per column kind", () => {
  assert.equal(encodeValue("bool", true), 1);
  assert.equal(encodeValue("bool", "f"), 0);
  assert.equal(encodeValue("bool", null), null);
  assert.equal(encodeValue("json", [1, { a: "b" }]), '[1,{"a":"b"}]');
  assert.equal(encodeValue("json", '{"a":1}'), '{"a":1}');
  assert.equal(encodeValue("json", "plain words"), '"plain words"');
  assert.equal(encodeValue("plain", "x"), "x");
  assert.equal(encodeValue("plain", 7), 7);
  assert.equal(encodeValue("plain", { a: 1 }), '{"a":1}');
});

test("sql literals double the quote and refuse NUL and non finite numbers", () => {
  assert.equal(sqlLiteral("it's"), "'it''s'");
  assert.equal(sqlLiteral(null), "NULL");
  assert.equal(sqlLiteral(12.5), "12.5");
  assert.throws(() => sqlLiteral("a\0b"), CopyError);
  assert.throws(() => sqlLiteral(Infinity), CopyError);
});

test("an upsert never replaces, and refuses an unknown column, a missing key and a row above 100 KB", () => {
  const sql = upsertStatement("counties", { id: "c", slug: "s", name: "n", short_name: "sn", is_published: true });
  assert.match(sql, /^INSERT INTO "counties" .* ON CONFLICT \("id"\) DO UPDATE SET /);
  assert.doesNotMatch(sql, /OR REPLACE/);
  assert.match(sql, /'sn', 1\)/);
  assert.throws(() => upsertStatement("counties", { id: "c", nope: 1 }), /column\(s\) the D1 schema does not know/);
  assert.throws(() => upsertStatement("counties", { slug: "s" }), /no primary key/);
  assert.throws(() => upsertStatement("counties", { id: "c", name: "x".repeat(100_001) }), /above D1's 100 KB/);
  assert.throws(() => upsertStatement("not_a_table", { id: 1 }), /not in the D1 schema/);
});

test("tables load parents before children", () => {
  const order = loadOrder(["cities", "counties", "redirects", "location_pages", "practice_areas"]);
  assert.ok(order.indexOf("counties") < order.indexOf("cities"));
  assert.ok(order.indexOf("cities") < order.indexOf("location_pages"));
  assert.ok(order.indexOf("practice_areas") < order.indexOf("location_pages"));
  assert.equal(new Set(order).size, 5);
});

test("statements are packed into files under the limit, each file knowing its tables", () => {
  const item = (table, c) => ({ table, sql: c.repeat(60) });
  const files = packStatements([item("a", "a"), item("a", "b"), item("b", "c")], 130);
  assert.equal(files.length, 2);
  assert.equal(files.map((f) => f.sql).join("\n").split("\n").length, 3);
  assert.deepEqual(files.map((f) => f.tables), [["a"], ["b"]]);
  // first-seen order, each table once
  assert.deepEqual(packStatements([item("b", "a"), item("a", "b"), item("b", "c")], 1000).map((f) => f.tables), [["b", "a"]]);
});

test("keys: the media bucket as it is, any other bucket prefixed; content types", () => {
  assert.equal(r2KeyOf("media", "a/b.png"), "a/b.png");
  assert.equal(r2KeyOf("attorney-headshots", "x.jpg"), "attorney-headshots/x.jpg");
  assert.equal(contentTypeOf("a.PNG"), "image/png");
  assert.equal(contentTypeOf("a.unknown"), "application/octet-stream");
});

test("an unknown target or mode is refused; each target is a fixed database and bucket (OPS-367)", async () => {
  await assert.rejects(run({ dryRun: true, target: "supabase", deps: {} }), /refused: unknown target/);
  await assert.rejects(run({ dryRun: true, target: "__proto__", deps: {} }), /refused: unknown target/);
  await assert.rejects(run({ dryRun: true, target: "staging", mode: "replace", deps: {} }), /refused: unknown mode/);
  assert.throws(() => realDeps("/tmp", "supabase", {}), /refused: unknown target/);
  assert.equal(STAGING_DB, "mmg-law-staging");
  assert.equal(STAGING_BUCKET, "mmg-law-media-staging");
  assert.equal(PRODUCTION_DB, "mmg-law-production");
  assert.equal(PRODUCTION_BUCKET, "mmg-law-media");
  assert.deepEqual(MODES, ["full", "delta"]);
  assert.equal(TARGETS.staging.mask, true);
  assert.equal(TARGETS.production.mask, false);
  assert.equal(TARGETS["local-fixture"].mask, true);
});

test("a dry run reads and checks everything and writes nothing", async () => {
  const { root } = buildFixtureExport();
  const db = memoryD1();
  const t = makeDeps({ root, db });
  const res = await run({ dryRun: true, target: "local-fixture", deps: t.deps });
  assert.equal(res.outcome, "dry run");
  assert.equal(t.calls.d1Files, 0);
  assert.equal(t.calls.r2Puts, 0);
  assert.equal(count(db, "counties"), 0);
  assert.ok(t.log.includes("dry run: nothing written"));
  assert.ok(t.log.some((l) => /would write 4 rows in 3 tables, 2 users and 2 files/.test(l)));
  // OPS-554: the dry run reads the staging keys back (a SELECT) and says how many tables, queries and keys
  assert.ok(t.log.includes("dry run: read back staging keys, 3 tables in 1 queries, 0 keys"));
});

test("a dry run that cannot read the staging keys back says which query failed (OPS-554)", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const q = t.deps.d1Query;
  t.deps.d1Query = (sql) => (/UNION ALL/.test(sql) || /AS k FROM/.test(sql) ? { ok: false } : q(sql));
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: t.deps }), /dry run: the staging tables could not be read back \(query 1 of 1\)/);
});

test("a write run loads tables, users and files, and verifies both sides", async () => {
  const { root } = buildFixtureExport();
  const db = memoryD1();
  const t = makeDeps({ root, db });
  const res = await run({ dryRun: false, target: "local-fixture", deps: t.deps });
  assert.equal(res.outcome, "complete");
  assert.equal(count(db, "counties"), 2);
  assert.equal(count(db, "cities"), 1);
  assert.equal(count(db, "redirects"), 1);
  assert.equal(count(db, "auth_users"), 2);
  assert.equal(count(db, "auth_accounts"), 0); // no hashes in the export: nobody gets an account row
  // values: booleans as 0 or 1, the quote in a name survives, an email is lower case
  assert.equal(db.prepare("SELECT is_published AS p FROM counties WHERE id = 'c-1'").get().p, 1);
  assert.equal(db.prepare("SELECT name FROM cities").get().name, "It's a Fixture City");
  assert.equal(db.prepare("SELECT email FROM auth_users WHERE id = 'u-1'").get().email, "one@example.test");
  // files: the media bucket's keys as they are, with a content type
  assert.deepEqual([...t.r2.keys()].sort(), ["a.png", "folder/b.jpg"]);
  assert.equal(t.r2.get("a.png").type, "image/png");
  assert.ok(t.log.includes("table counties: export 2, d1 2, match yes"));
  assert.ok(t.log.includes("auth users: export 2, d1 2, invites 2"));
  assert.ok(t.log.includes("media: export 2, r2 2, match yes"));
  assert.ok(t.log.includes("copy fixture: 3 tables match, 2 users, 2 files"));
  assert.equal(t.log.at(-1), "copy complete");
});

test("a second run gives the same result and keeps child rows", async () => {
  const { root } = buildFixtureExport();
  const db = memoryD1();
  await run({ dryRun: false, target: "local-fixture", deps: makeDeps({ root, db }).deps });
  const t2 = makeDeps({ root, db });
  await run({ dryRun: false, target: "local-fixture", deps: t2.deps });
  assert.equal(count(db, "counties"), 2);
  assert.equal(count(db, "cities"), 1); // an upsert does not cascade a delete into the cities
  assert.equal(count(db, "auth_users"), 2);
  assert.equal(t2.log.at(-1), "copy complete");
});

test("no row value, email, key or file name reaches the log", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  await run({ dryRun: false, target: "local-fixture", deps: t.deps });
  const all = t.log.join("\n");
  for (const secret of ["Fixture One", "Fixture City", "example.test", "User One", "a.png", "b.jpg", "/old", "/new"])
    assert.ok(!all.includes(secret), `the log must not hold ${secret}`);
});

test("refusals: no export, staging D1 without the auth tables, without the schema", async () => {
  const empty = mkdtempSync(join(tmpdir(), "copy-empty-"));
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: makeDeps({ root: empty, db: memoryD1() }).deps }), /refused: no complete export/);

  const { root } = buildFixtureExport();
  await assert.rejects(
    run({ dryRun: true, target: "local-fixture", deps: makeDeps({ root, db: memoryD1({ auth: false }) }).deps }),
    /staging D1 lacks the auth tables, apply 0002_auth.sql \(OPS-457\)/,
  );
  const bare = new DatabaseSync(":memory:");
  bare.exec(migration("0002_auth.sql"));
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: makeDeps({ root, db: bare }).deps }), /staging D1 lacks 3 table\(s\)/);
});

test("refusals: an export with a missing expected table, a short table or a wrong checksum", async () => {
  const a = buildFixtureExport();
  const m = JSON.parse(readFileSync(join(a.prefix, "manifest.json"), "utf8"));
  m.tables.missingExpected = ["leads"];
  writeFileSync(join(a.prefix, "manifest.json"), JSON.stringify(m));
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: makeDeps({ root: a.root, db: memoryD1() }).deps }), /no complete export/);

  const b = buildFixtureExport();
  const mb = JSON.parse(readFileSync(join(b.prefix, "manifest.json"), "utf8"));
  mb.tables.items[0].exported = 1;
  writeFileSync(join(b.prefix, "manifest.json"), JSON.stringify(mb));
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: makeDeps({ root: b.root, db: memoryD1() }).deps }), /was exported with 1 of 2 rows/);

  const c = buildFixtureExport();
  writeFileSync(join(c.prefix, "tables", "counties.json"), "[]");
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: makeDeps({ root: c.root, db: memoryD1() }).deps }), /checksum differs for tables\/counties.json/);
});

test("the staging target needs all 27 expected tables", async () => {
  const { root } = buildFixtureExport();
  await assert.rejects(run({ dryRun: true, target: "staging", deps: makeDeps({ root, db: memoryD1() }).deps }), /the export lacks 24 expected table\(s\)/);
});

test("a file that differs from its checksum is refused before anything is written", async () => {
  const { root, prefix } = buildFixtureExport();
  const db = memoryD1();
  const t = makeDeps({ root, db });
  // break the media part: repack it with different content but keep the manifest
  const bad = mkdtempSync(join(tmpdir(), "copy-bad-"));
  writeFileSync(join(bad, "x"), "x");
  spawnSync("tar", ["-czf", join(prefix, "storage-media-part-001.tar.gz"), "-C", bad, "x"]);
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /checksum differs for storage-media-part-001.tar.gz/);
  assert.equal(t.calls.d1Files, 0);
  assert.equal(count(db, "counties"), 0);
});

test("a verify mismatch exits non zero: a table that lost a row after the load", async () => {
  const { root } = buildFixtureExport();
  const db = memoryD1();
  const t = makeDeps({ root, db });
  const d1File = t.deps.d1File;
  t.deps.d1File = (f) => {
    const r = d1File(f);
    db.exec("DELETE FROM redirects"); // the copy "loses" a row
    return r;
  };
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /verify failed: 1 check\(s\) did not match/);
  assert.ok(t.log.includes("table redirects: export 1, d1 0, match no"));
});

test("a verify mismatch on a file: the bucket answers different bytes", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const r2Get = t.deps.r2Get;
  t.deps.r2Get = (key, file) => {
    const r = r2Get(key, file);
    if (key === "a.png") writeFileSync(file, "other bytes");
    return r;
  };
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /verify failed/);
  assert.ok(t.log.includes("media: export 2, r2 1, match no"));
});

test("a denied token is said plainly", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  t.deps.d1File = () => ({ ok: false, denied: true });
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /refused: the token may not edit D1/);
  const t2 = makeDeps({ root, db: memoryD1() });
  t2.deps.r2Put = () => ({ ok: false, denied: true });
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t2.deps }), /refused: the token may not write R2/);
});

test("pkQuery gives statements of at most 5 SELECT terms, every table once (OPS-554)", () => {
  const q = pkQuery(["counties", "cities"]);
  assert.equal(q.length, 1);
  assert.match(q[0], /SELECT 'counties' AS t, CAST\("id" AS TEXT\) AS k FROM "counties" UNION ALL SELECT 'cities'/);
  const all = pkQuery(EXPECTED_TABLES);
  assert.equal(D1_MAX_COMPOUND, 5);
  assert.equal(all.length, 6, "27 tables in groups of 5 are 6 statements");
  for (const sql of all) assert.ok(sql.split(" UNION ALL ").length <= 5, "no statement above 5 terms");
  const named = all.flatMap((sql) => [...sql.matchAll(/SELECT '(\w+)' AS t/g)].map((m) => m[1]));
  assert.deepEqual([...named].sort(), [...EXPECTED_TABLES].sort());
});

test("a composite key is still one string per row in the grouped read (OPS-554)", () => {
  const [q] = pkQuery(["error_counts"]);
  assert.match(q, /CAST\("env" AS TEXT\) \|\| char\(31\) \|\| CAST\("route" AS TEXT\) \|\| char\(31\) \|\| CAST\("hour" AS TEXT\)/);
});

// ---- generated columns (OPS-554) ----------------------------------------------------------------------------

test("the generated columns are read from the real migrations: only blog_posts.word_count today (OPS-554)", () => {
  assert.deepEqual(GENERATED_COLUMNS, { blog_posts: ["word_count"] });
  const sample = `CREATE TABLE IF NOT EXISTS t (\n  -- a GENERATED ALWAYS AS comment\n  a TEXT,\n  b INTEGER GENERATED ALWAYS AS (a || 'x') STORED\n);\nCREATE TABLE u (\n  c INTEGER\n);`;
  assert.deepEqual(generatedColumnsOf(sample), { t: ["b"] });
});

test("a blog_posts row that carries word_count gives a statement without it, and D1 computes it (OPS-554)", () => {
  const row = { id: "b-1", slug: "s", title: "T", body_md: "one two three four", word_count: 99 };
  const sql = upsertStatement("blog_posts", row);
  assert.doesNotMatch(sql, /word_count/);
  assert.match(sql, /"body_md"/);
  const db = memoryD1();
  db.exec(sql);
  assert.equal(db.prepare("SELECT word_count AS n FROM blog_posts WHERE id = 'b-1'").get().n, 4, "computed from the body, not the exported 99");
  db.exec(sql); // the upsert path on a second load
  assert.equal(count(db, "blog_posts"), 1);
  // a column the schema does not know is still refused, and the generated one stays known
  assert.throws(() => upsertStatement("blog_posts", { ...row, nope: 1 }), /column\(s\) the D1 schema does not know/);
});

test("the same statement before the fix fails on D1's own rule: writing word_count is refused (OPS-554)", () => {
  const db = memoryD1();
  assert.throws(() => db.exec(`INSERT INTO blog_posts (id, slug, title, body_md, word_count) VALUES ('b', 's', 't', 'x', 5)`), /generated column/);
});

test("a write run over 8 tables reads the keys back in 2 queries, and word_count is left to D1 (OPS-554)", async () => {
  const extra = {
    testimonials: [{ id: "q-1", client_initials: "A.B.", quote: "invented" }],
    rate_limits: [{ key: "k-1" }],
    error_counts: [{ env: "e", route: "r", hour: "h" }],
    firm_settings: [{ id: 1 }],
    blog_posts: [{ id: "b-1", slug: "s-1", title: "T", body_md: "one two three", word_count: 99 }],
  };
  const { root } = buildFixtureExport(undefined, extra);
  const db = memoryD1();
  const t = makeDeps({ root, db });
  const res = await run({ dryRun: false, target: "local-fixture", deps: t.deps });
  assert.equal(res.outcome, "complete");
  assert.ok(t.log.includes("table blog_posts: 1 generated column left to D1 (word_count)"));
  assert.equal(db.prepare("SELECT word_count AS n FROM blog_posts").get().n, 3);
  assert.ok(t.log.includes("table error_counts: export 1, d1 1, match yes"));
  assert.ok(t.log.includes("table blog_posts: export 1, d1 1, match yes"));
  assert.ok(t.log.includes("copy fixture: 8 tables match, 2 users, 2 files"));
  // the dry run on the same export: 8 tables in 2 queries
  const dry = makeDeps({ root, db: memoryD1() });
  await run({ dryRun: true, target: "local-fixture", deps: dry.deps });
  assert.ok(dry.log.includes("dry run: read back staging keys, 8 tables in 2 queries, 0 keys"));
});

test("a failed grouped read says which query failed (OPS-554)", async () => {
  const { root } = buildFixtureExport(undefined, {
    testimonials: [{ id: "q-1", client_initials: "A.B.", quote: "invented" }],
    rate_limits: [{ key: "k-1" }],
    error_counts: [{ env: "e", route: "r", hour: "h" }],
    firm_settings: [{ id: 1 }],
    blog_posts: [{ id: "b-1", slug: "s-1", title: "T", body_md: "x" }],
  });
  const t = makeDeps({ root, db: memoryD1() });
  const q = t.deps.d1Query;
  let reads = 0;
  t.deps.d1Query = (sql) => (/ AS k FROM /.test(sql) && ++reads === 2 ? { ok: false } : q(sql));
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /verify failed: the staging tables could not be read back \(query 2 of 2\)/);
});

// ---- the cause kept privately (OPS-554) ---------------------------------------------------------------------

test("d1Cause knows the generated column, compound, size and syntax shapes and prints fixed words only (OPS-554)", () => {
  assert.equal(d1Cause(`cannot INSERT into generated column "word_count"`, 1), "cannot INSERT into generated column word_count");
  assert.equal(d1Cause(`cannot UPDATE generated column "word_count"`, 1), "cannot UPDATE generated column word_count");
  assert.equal(d1Cause(`cannot INSERT into generated column "bad name"`, 1), "cannot INSERT into generated column");
  assert.equal(d1Cause("too many terms in compound SELECT: SQLITE_ERROR", 1), "too many terms in compound SELECT");
  assert.equal(d1Cause("string or blob too big: SQLITE_TOOBIG", 1), "string or blob too big");
  assert.equal(d1Cause(`near 'Secret Value': syntax error`, 1), "syntax error");
  assert.equal(d1Cause("syntax error near 'Secret Value'", 1), "syntax error");
  assert.equal(d1Cause(`unrecognized token: "'Secret Value"`, 1), "unrecognized token");
  // what the real run met before this change: the message is now a known shape
  assert.equal(d1Cause(`X [ERROR] cannot INSERT into generated column "word_count": SQLITE_ERROR`, 1), "cannot INSERT into generated column word_count");
});

test("a failed load keeps wrangler's raw text privately and prints only the key and the length (OPS-554)", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const raw = `X [ERROR] weird failure near 'Secret Value' for who@example.test at https://x.test/p`;
  const kept = [];
  const d1File = t.deps.d1File;
  let seen = 0;
  t.deps.d1File = (f) => (++seen === 2 ? { ok: false, cause: d1Cause(raw, 1), raw } : d1File(f));
  t.deps.keepRaw = (key, text) => {
    kept.push({ key, text });
    return { ok: true };
  };
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /the load failed \(file 2 of 2, tables: auth_users\): unrecognized error/);
  assert.deepEqual(kept, [{ key: "diagnostics/20261129T120000Z/load-file-2.txt", text: raw }]);
  assert.ok(t.log.includes(`raw output of file 2 kept privately: diagnostics/20261129T120000Z/load-file-2.txt (${raw.length} characters)`));
  assert.ok(t.log.some((l) => /^file 2: 2 statements, largest \d+ bytes \(table auth_users\)$/.test(l)));
  const all = t.log.join("\n");
  for (const secret of ["Secret", "who@", "example", "https", "weird"]) assert.ok(!all.includes(secret), `the log must not hold ${secret}`);
});

test("a raw text that cannot be kept, and the local fixture, are said in one line (OPS-554)", async () => {
  const { root } = buildFixtureExport();
  const fail = (deps) => {
    const d1File = deps.d1File;
    let seen = 0;
    deps.d1File = (f) => (++seen === 2 ? { ok: false, cause: "x", raw: "raw" } : d1File(f));
  };
  const a = makeDeps({ root, db: memoryD1() });
  fail(a.deps);
  a.deps.keepRaw = () => ({ ok: false, status: 7 });
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: a.deps }), /the load failed/);
  assert.ok(a.log.includes("raw output of file 2 could not be kept (exit 7)"));
  const b = makeDeps({ root, db: memoryD1() });
  fail(b.deps);
  b.deps.keepRaw = () => ({ ok: false, local: true });
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: b.deps }), /the load failed/);
  assert.ok(b.log.includes("raw output not kept: local fixture"));
});

test("a denied token keeps nothing: no raw text goes anywhere (OPS-554)", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  let puts = 0;
  t.deps.keepRaw = () => (puts++, { ok: true });
  t.deps.d1File = () => ({ ok: false, denied: true, raw: "403 not authorized" });
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /refused: the token may not edit D1/);
  assert.equal(puts, 0);
});

test("the real keepRaw puts the text under the key in the export bucket; the local target puts nothing (OPS-554)", () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-keep-"));
  const log = join(dir, "args.json");
  const fake = join(dir, "fake-wrangler.cjs");
  writeFileSync(fake, `const fs = require("node:fs"); const a = process.argv.slice(2); const f = a[a.indexOf("--file") + 1];
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: a, body: fs.readFileSync(f, "utf8") }));`);
  const real = realDeps(dir, "staging", { CLOUDFLARE_API_TOKEN: "tok-0123456789" }, { wrangler: [process.execPath, fake] });
  assert.deepEqual(real.keepRaw("diagnostics/20261206T000000Z/load-file-7.txt", "the raw text"), { ok: true, status: 0 });
  const { args, body } = JSON.parse(readFileSync(log, "utf8"));
  assert.equal(body, "the raw text");
  assert.deepEqual(args.slice(0, 4), ["r2", "object", "put", "mmg-law-supabase-export/diagnostics/20261206T000000Z/load-file-7.txt"]);
  assert.ok(args.includes("--remote") && args.includes("text/plain"));
  assert.equal(existsSync(join(dir, "raw-output.txt")), false, "the temp file is removed");
  assert.deepEqual(realDeps(dir, "local-fixture", {}).keepRaw("k", "t"), { ok: false, local: true });
});

test("the raw text has the token and account id replaced, and a failed real file carries it (OPS-554)", () => {
  assert.equal(withoutSecrets("a tok-0123456789 b acct-9876543210 c", { CLOUDFLARE_API_TOKEN: "tok-0123456789", CLOUDFLARE_ACCOUNT_ID: "acct-9876543210" }), "a [x] b [x] c");
  assert.equal(withoutSecrets("short ab", { CLOUDFLARE_API_TOKEN: "ab" }), "short ab", "a value under 8 characters is not replaced");
  const dir = mkdtempSync(join(tmpdir(), "copy-fail-"));
  const fake = join(dir, "fake-wrangler.cjs");
  writeFileSync(fake, `process.stderr.write("X [ERROR] cannot INSERT into generated column \\"word_count\\" token tok-0123456789"); process.exit(1);`);
  const real = realDeps(dir, "staging", { CLOUDFLARE_API_TOKEN: "tok-0123456789" }, { wrangler: [process.execPath, fake] });
  const r = real.d1File(join(dir, "x.sql"));
  assert.equal(r.ok, false);
  assert.equal(r.cause, "cannot INSERT into generated column word_count");
  assert.match(r.raw, /token \[x\]/);
  assert.doesNotMatch(r.raw, /tok-0123456789/);
  const ok = realDeps(dir, "staging", {}, { wrangler: [process.execPath, "-e", "0"] }).d1File(join(dir, "x.sql"));
  assert.equal(ok.ok, true);
  assert.equal(ok.raw, undefined);
});

// ---- reads from R2 with a time limit and tries (OPS-541) ----------------------------------------------------

/** getObject that fails `fails` times with a timeout (the first answer wraps wrangler's stderr), then reads the fixture. */
function flaky(t, root, { match, fails, answer }) {
  const real = t.deps.getObject;
  const seen = { n: 0, timeouts: [] };
  t.deps.getObject = (key, file, opts) => {
    if (key.includes(match)) {
      seen.timeouts.push(opts?.timeoutMs);
      if (++seen.n <= fails) return answer;
    }
    return real(key, file, opts);
  };
  return seen;
}

test("the media archive fails twice, then succeeds: the run completes, two try lines, waits 15 and 30 seconds", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const seen = flaky(t, root, { match: ".tar.gz", fails: 2, answer: { ok: false, status: "timeout", tail: "connect ETIMEDOUT 10.0.0.1:443" } });
  const res = await run({ dryRun: false, target: "local-fixture", deps: t.deps });
  assert.equal(res.outcome, "complete");
  assert.equal(seen.n, 3);
  assert.deepEqual(t.calls.waits, [15_000, 30_000]);
  assert.deepEqual(seen.timeouts, [8 * 60_000, 8 * 60_000, 8 * 60_000], "an archive gets 8 minutes a try");
  const tries = t.log.filter((l) => l.startsWith("download try "));
  assert.equal(tries.length, 2);
  assert.equal(tries[0], "download try 1 of 4: exit timeout, connect ETIMEDOUT 10.0.0.1:443");
  assert.equal(t.log.at(-1), "copy complete");
});

test("every try fails: four lines, three waits, and the refusal says failed, not missing", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const seen = flaky(t, root, { match: ".tar.gz", fails: 99, answer: { ok: false, status: 1, tail: "network reset" } });
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), (e) => {
    assert.ok(e instanceof CopyError);
    assert.match(e.message, /refused: download of .+\.tar\.gz failed after 4 tries/);
    assert.doesNotMatch(e.message, /missing from the export/);
    return true;
  });
  assert.equal(seen.n, 4);
  assert.deepEqual(t.calls.waits, [15_000, 30_000, 60_000]);
  assert.equal(t.log.filter((l) => l.startsWith("download try ")).length, 4);
  assert.equal(t.calls.d1Files, 0, "nothing is written when a download fails");
});

test("a not-found answer is called missing after one try, with no wait", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const seen = flaky(t, root, { match: ".tar.gz", fails: 99, answer: { ok: false, notFound: true, status: 1, tail: "NoSuchKey" } });
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: t.deps }), /refused: .+\.tar\.gz is missing from the export/);
  assert.equal(seen.n, 1);
  assert.deepEqual(t.calls.waits, []);
  assert.equal(t.log.filter((l) => l.startsWith("download try ")).length, 0);
});

test("a denied token stops after one try and an ordinary object gets 2 minutes a try", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const seen = flaky(t, root, { match: "manifest.json", fails: 99, answer: { ok: false, denied: true, status: 1 } });
  await assert.rejects(run({ dryRun: true, target: "local-fixture", deps: t.deps }), /refused: the token may not read R2/);
  assert.deepEqual(seen.timeouts, [2 * 60_000]);
  assert.deepEqual(t.calls.waits, []);
});

test("the try lines and the tail name no key, file, bucket, id, email or address", async () => {
  const { root } = buildFixtureExport();
  const t = makeDeps({ root, db: memoryD1() });
  const dirty = "ENOENT /tmp/copy-test-x/dl/storage-media-part-001.tar.gz exports/20261204T010203Z/storage-media-part-001.tar.gz in mmg-law-supabase-export by ops@example.test see https://api.cloudflare.com/client/v4/accounts/abc 0123456789abcdef0123456789abcdef \u001b[31mred\u001b[0m";
  flaky(t, root, { match: ".tar.gz", fails: 1, answer: { ok: false, status: 1, tail: dirty } });
  await run({ dryRun: true, target: "local-fixture", deps: t.deps });
  const line = t.log.find((l) => l.startsWith("download try "));
  assert.ok(line, "one failed try is logged");
  for (const bad of ["storage-media", "exports/", "20261204T", "mmg-law-supabase-export", "example.test", "cloudflare.com", "0123456789abcdef", "copy-test", "\u001b"])
    assert.ok(!line.includes(bad), `the line must not hold ${bad}: ${line}`);
  assert.ok(line.length < 300);
});

test("scrubTail keeps only the last 200 characters, whitespace collapsed", () => {
  assert.equal(scrubTail("a\n\n  b\tc"), "a b c");
  assert.equal(scrubTail("x".repeat(10) + " " + "y ".repeat(300)).length, 200);
  assert.equal(scrubTail("failed for exports/abc/part.tar.gz now", { key: "exports/abc/part.tar.gz" }), "failed for [x] now");
  assert.equal(scrubTail(undefined), "");
});

test("getWithRetry returns at once when the first try works", async () => {
  const waits = [];
  const log = [];
  const deps = { dir: "/d", log: (l) => log.push(l), sleep: async (ms) => waits.push(ms), getObject: () => ({ ok: true }) };
  assert.deepEqual(await getWithRetry(deps, "k", "/f", { name: "n.json" }), { ok: true });
  assert.deepEqual(waits, []);
  assert.deepEqual(log, []);
});

// OPS-541 (Codex review on #274): a timed-out download must not leave anything running that can still write.
// The stand-in plays `pnpm exec wrangler`: it starts a grandchild (the "wrangler") that lets go of the output pipes,
// marks that it started, and writes the download file after the time limit. The parent then hangs until killed.
const FAKE_WRANGLER = `
const { spawn } = require("node:child_process");
const file = process.argv[process.argv.indexOf("--file") + 1];
const code = "require('node:fs').writeFileSync(process.argv[1] + '.started', '');" +
  "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'late bytes'), 1200);";
spawn(process.execPath, ["-e", code, file], { stdio: "ignore" });
setInterval(() => {}, 1000);
`;

test("a timed-out download kills the whole wrangler process tree: nothing writes the file after the try ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-kill-"));
  const fake = join(dir, "fake-wrangler.cjs");
  writeFileSync(fake, FAKE_WRANGLER);
  const file = join(dir, "download.bin");
  const deps = realDeps(dir, "staging", process.env, { wrangler: [process.execPath, fake] });
  const r = await deps.getObject("db/part.json", file, { timeoutMs: 600 });
  assert.equal(r.ok, false);
  assert.equal(r.status, "timeout");
  assert.ok(existsSync(`${file}.started`), "the grandchild ran before the time limit");
  await new Promise((res) => setTimeout(res, 1500)); // past the grandchild's write time
  assert.equal(existsSync(file), false, "no write after the timeout");
});

test("a failed load file names its number, its tables and the D1 cause (OPS-550)", async () => {
  const { root } = buildFixtureExport();
  const db = memoryD1();
  // staging already holds a user with another id and the email of a fixture user
  db.exec(`INSERT INTO auth_users (id, email, name) VALUES ('other-id', 'one@example.test', 'x')`);
  const t = makeDeps({ root, db });
  await assert.rejects(
    run({ dryRun: false, target: "local-fixture", deps: t.deps }),
    (err) => {
      assert.ok(err instanceof CopyError);
      assert.equal(err.message, "the load failed (file 2 of 2, tables: auth_users): UNIQUE constraint failed: auth_users.email");
      return true;
    },
  );
  assert.ok(t.log.some((l) => /^loaded file 1 of 2 \(tables: .*\bcounties\b.*\)$/.test(l)));
});

test("a cause that is not on the allow-list prints no text of it (OPS-550)", () => {
  const raw = `X [ERROR] weird failure near 'Secret Value' for who@example.test at https://x.test/p`;
  const out = d1Cause(raw, 1);
  assert.match(out, /^unrecognized error \(exit 1, \d+ characters\)$/);
  assert.doesNotMatch(out, /Secret|who@|example|https/);
  // a known shape keeps its fixed words and plain names, and drops a quoted value around it
  assert.equal(d1Cause(`error: UNIQUE constraint failed: leads.email: SQLITE_CONSTRAINT 'Secret Value'`, 1), "UNIQUE constraint failed: leads.email");
  assert.equal(d1Cause("CHECK constraint failed: json_valid(tags)", 1), "CHECK constraint failed");
  assert.equal(d1Cause("no such table: leads", 1), "no such table: leads");
  assert.equal(d1Cause("Network connection lost", 1), "Network connection lost");
  assert.equal(d1Cause("\u001b[31mFOREIGN KEY constraint failed\u001b[0m", 1), "FOREIGN KEY constraint failed");
});

test("a rerun after a failed file loads the same rows as one clean run (OPS-550)", async () => {
  const { root } = buildFixtureExport();
  const cleanDb = memoryD1();
  const clean = makeDeps({ root, db: cleanDb });
  await run({ dryRun: false, target: "local-fixture", deps: clean.deps });

  const db = memoryD1();
  const t = makeDeps({ root, db });
  const d1File = t.deps.d1File;
  let seen = 0;
  t.deps.d1File = (f) => (++seen === 2 ? { ok: false, cause: d1Cause("Network connection lost", 1) } : d1File(f));
  await assert.rejects(run({ dryRun: false, target: "local-fixture", deps: t.deps }), /the load failed \(file 2 of 2, tables: auth_users\): Network connection lost/);
  assert.equal(count(db, "counties"), 2); // file 1 stayed loaded
  const again = makeDeps({ root, db, r2: t.r2 });
  await run({ dryRun: false, target: "local-fixture", deps: again.deps });
  for (const tb of ["counties", "cities", "redirects", "auth_users"]) assert.equal(count(db, tb), count(cleanDb, tb));
  assert.deepEqual(again.log.filter((l) => /^(table |auth users|media|copy)/.test(l)), clean.log.filter((l) => /^(table |auth users|media|copy)/.test(l)));
});

// ---- MMG-M5: people's details are masked on the way into staging ------------------------------------------------

const LEAD = {
  id: "l-1", full_name: "Real Person", email: "real.person@example.com", phone: "+13105551234",
  description: "I was hit at the corner of Main and 1st.", consent_contact: true, consent_ip: "203.0.113.9",
  user_agent: "Mozilla/5.0 real", referrer: "https://search.example/?q=lawyer", gclid: "real-gclid",
  rejection_reason: null, intake: { injuries: "real answer" }, status: "new", tags: ["car"],
  created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z",
}; // prettier-ignore

test("maskRow replaces people's details, keeps ids, NULLs and content tables as they are", () => {
  assert.deepEqual(MASKED_TABLES, ["leads", "lead_notes", "lead_messages", "tasks", "audit_log", "api_keys"]);
  const m = maskRow("leads", LEAD);
  assert.equal(m.id, "l-1");
  assert.equal(m.status, "new");
  assert.deepEqual(m.tags, ["car"]);
  assert.equal(m.rejection_reason, null);
  assert.match(m.full_name, /^Test Lead [0-9a-f]{6}$/);
  assert.match(m.email, /^lead-[0-9a-f]{8}@example\.invalid$/);
  assert.match(m.phone, /^\+18185550[1][0-9]{2}$/);
  assert.equal(m.consent_ip, "192.0.2.1");
  assert.deepEqual(m.intake, {});
  const text = JSON.stringify(m);
  for (const real of ["Real Person", "real.person", "5551234", "Main and 1st", "203.0.113.9", "real answer", "real-gclid", "search.example"])
    assert.ok(!text.includes(real), real);
  // the same row masks the same way on every run
  assert.deepEqual(maskRow("leads", LEAD), m);
  assert.equal(maskRow("lead_notes", { id: "n", lead_id: "l-1", body: "private" }).body, "Masked note.");
  const msg = maskRow("lead_messages", { id: "m", lead_id: "l-1", body: "private", subject: null });
  assert.equal(msg.body, "Masked message.");
  assert.equal(msg.subject, null);
  const audit = maskRow("audit_log", { id: "a", entity: "leads", action: "update", diff: { full_name: "Real Person" }, ip: "203.0.113.9" });
  assert.equal(audit.diff, null);
  assert.equal(audit.ip, "192.0.2.1");
  const task = maskRow("tasks", { id: "t", lead_id: "l-1", title: "Call Real Person about the crash", done: 0 });
  assert.equal(task.title, "Masked task.");
  assert.equal(task.lead_id, "l-1");
  const taskAudit = maskRow("audit_log", { id: "t2", entity: "tasks", action: "create", diff: { title: "Call Real Person" }, ip: null });
  assert.equal(taskAudit.diff, null);
  const content = maskRow("audit_log", { id: "b", entity: "blog_posts", action: "update", diff: { title: "T" }, ip: null });
  assert.deepEqual(content.diff, { title: "T" });
  assert.equal(content.ip, null);
  const county = { id: "c", name: "Real County" };
  assert.equal(maskRow("counties", county), county);
});

test("a write run loads masked leads, notes and messages that D1's rules accept", async () => {
  const { root } = buildFixtureExport(undefined, {
    leads: [LEAD],
    lead_notes: [{ id: "n-1", lead_id: "l-1", body: "Client said private things" }],
    lead_messages: [{ id: "m-1", lead_id: "l-1", channel: "email", direction: "outbound", subject: "About your case", body: "Dear Real Person" }],
    audit_log: [{ id: "a-1", entity: "leads", entity_id: "l-1", action: "create", diff: { phone: "+13105551234" }, ip: "203.0.113.9" }],
  });
  const db = memoryD1();
  const t = makeDeps({ root, db });
  const res = await run({ dryRun: false, target: "local-fixture", deps: t.deps });
  assert.equal(res.outcome, "complete");
  assert.ok(t.log.includes("masked for staging: audit_log 1, leads 1, lead_messages 1, lead_notes 1"));
  assert.ok(t.log.includes("table leads: export 1, d1 1, match yes"));
  const dump = JSON.stringify([
    db.prepare("SELECT * FROM leads").all(),
    db.prepare("SELECT * FROM lead_notes").all(),
    db.prepare("SELECT * FROM lead_messages").all(),
    db.prepare("SELECT * FROM audit_log").all(),
  ]);
  for (const real of ["Real Person", "real.person", "5551234", "Main and 1st", "203.0.113.9", "private things", "About your case"])
    assert.ok(!dump.includes(real), real);
  assert.ok(!t.log.join("\n").includes("Real Person"));
});

/** What the live site stores for a key: its SHA-256. The key itself is made up here. */
const hashOf = (key) => createHash("sha256").update(key).digest("hex");
const KEYS = [
  { id: "k-1", name: "Crew blog drafter", prefix: "mmg_aaaaaa", key_hash: hashOf("made-up key one"), scopes: ["posts:write"], note: null, revoked_at: null },
  { id: "k-2", name: "Old", prefix: "mmg_bbbbbb", key_hash: hashOf("made-up key two"), scopes: [], note: null, revoked_at: "2026-10-01T00:00:00.000Z" },
]; // prettier-ignore

test("maskRow leaves no API key of the live site working: no hash, no prefix, revoked", () => {
  const [a, b] = KEYS.map((k) => maskRow("api_keys", k));
  assert.equal(a.id, "k-1");
  assert.equal(a.name, "Crew blog drafter");
  assert.match(a.key_hash, /^masked-/);
  assert.match(a.prefix, /^masked-/);
  assert.ok(a.revoked_at);
  assert.equal(b.revoked_at, "2026-10-01T00:00:00.000Z");
  assert.notEqual(a.key_hash, b.key_hash, "the columns are UNIQUE");
  assert.deepEqual(maskRow("api_keys", KEYS[0]), a, "the same on every run");
});

test("a staging copy loads no working key, also over a row an earlier copy left working; production keeps them", async () => {
  const { root } = buildFixtureExport(undefined, { api_keys: KEYS });
  const db = memoryD1();
  db.prepare("INSERT INTO api_keys (id, name, prefix, key_hash) VALUES (?, ?, ?, ?)").run("k-1", "Crew blog drafter", KEYS[0].prefix, KEYS[0].key_hash);
  const t = makeDeps({ root, db });
  assert.equal((await run({ dryRun: false, target: "local-fixture", deps: t.deps })).outcome, "complete");
  assert.ok(t.log.includes("table api_keys: export 2, d1 2, match yes"));
  const rows = db.prepare("SELECT key_hash, prefix, revoked_at FROM api_keys").all();
  for (const r of rows) assert.ok(r.revoked_at && !KEYS.some((k) => k.key_hash === r.key_hash || k.prefix === r.prefix));

  const live = fullExport({ api_keys: KEYS });
  const prod = new DatabaseSync(":memory:");
  const p = makeDeps({ root: live.root, db: prod });
  assert.equal((await run({ dryRun: false, target: "production", deps: p.deps })).outcome, "complete");
  assert.equal(prod.prepare("SELECT key_hash FROM api_keys WHERE id = 'k-1'").get().key_hash, KEYS[0].key_hash);
});

// ---- the production target and the delta mode (OPS-367) -------------------------------------------------------

/** All 27 expected tables (production is strict like staging): the fixture's three, these rows, the rest empty. */
function fullExport(rows = {}) {
  const extra = Object.fromEntries(EXPECTED_TABLES.filter((t) => !["counties", "cities", "redirects"].includes(t)).map((t) => [t, []]));
  return buildFixtureExport(undefined, { ...extra, ...rows });
}

test("the schema files are migrations/d1 in order", () => {
  assert.deepEqual(SCHEMA_FILES.map((f) => f.split(/[\\/]/).at(-1)), ["0001_schema.sql", "0002_auth.sql", "0003_lead_replies.sql"]);
});

test("production dry run on an empty database says the schema comes first and writes nothing", async () => {
  const { root } = fullExport({ leads: [LEAD] });
  const db = new DatabaseSync(":memory:");
  const t = makeDeps({ root, db });
  const res = await run({ dryRun: true, target: "production", deps: t.deps });
  assert.equal(res.outcome, "dry run");
  assert.equal(t.calls.d1Files, 0);
  assert.equal(t.calls.r2Puts, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n, 0);
  assert.ok(t.log.includes("target: mmg-law-production and mmg-law-media, full, dry run"));
  assert.ok(t.log.includes("dry run: production D1 lacks 28 table(s), a write run applies the schema first (3 files)"));
  assert.ok(t.log.includes("not masked: production gets the rows as they are"));
  assert.ok(t.log.some((l) => /would write 5 rows in 27 tables, 2 users and 2 files/.test(l)));
});

test("production write on an empty database applies the schema, loads the rows unmasked and verifies", async () => {
  const { root } = fullExport({ leads: [LEAD] });
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const t = makeDeps({ root, db });
  const res = await run({ dryRun: false, target: "production", deps: t.deps });
  assert.equal(res.outcome, "complete");
  assert.ok(t.log.includes("applied the schema: 3 files"));
  assert.equal(count(db, "lead_triage"), 0, "the lead reply tables of 0003 come with the schema, empty");
  assert.equal(db.prepare("SELECT full_name FROM leads").get().full_name, "Real Person");
  assert.equal(count(db, "counties"), 2);
  assert.equal(count(db, "auth_users"), 2);
  assert.ok(t.log.includes("table leads: export 1, d1 1, match yes"));
  assert.ok(t.log.includes("media: export 2, r2 2, match yes"));
  assert.ok(!t.log.some((l) => /masked for staging/.test(l)));
  assert.ok(!t.log.join("\n").includes("Real Person"), "a value never reaches the log, masked or not");
  assert.equal(t.log.at(-1), "copy complete");
  // a second full run before the switch changes nothing
  const t2 = makeDeps({ root, db, r2: t.r2 });
  assert.equal((await run({ dryRun: false, target: "production", deps: t2.deps })).outcome, "complete");
  assert.ok(!t2.log.includes("applied the schema: 3 files"), "the schema is applied only to an empty database");
});

test("production full is refused once the site has written a row the export lacks; nothing is written", async () => {
  const { root } = fullExport({ leads: [LEAD] });
  const db = memoryD1();
  await run({ dryRun: false, target: "production", deps: makeDeps({ root, db }).deps });
  db.exec(`INSERT INTO leads (id, full_name, email, phone, description, consent_contact) VALUES ('l-new', 'Site Lead', 's@example.test', '+13105550000', 'x', 1)`);
  db.exec(`UPDATE counties SET name = 'Edited on the site' WHERE id = 'c-1'`);
  const t = makeDeps({ root, db });
  await assert.rejects(run({ dryRun: false, target: "production", deps: t.deps }), /already holds rows the export lacks, the site has written to it; use mode delta/);
  assert.equal(t.calls.d1Files, 0);
  assert.equal(t.calls.r2Puts, 0);
  assert.equal(db.prepare("SELECT name FROM counties WHERE id = 'c-1'").get().name, "Edited on the site");
  assert.ok(t.log.includes("D1 holds keys the export lacks: leads 1"));
});

test("delta inserts only the rows D1 lacks and keeps what the site wrote", async () => {
  const first = fullExport({ leads: [LEAD] });
  const db = memoryD1();
  await run({ dryRun: false, target: "production", deps: makeDeps({ root: first.root, db }).deps });
  // after the switch: the site edits a county and takes a lead; Supabase took one more lead before the switch
  db.exec(`UPDATE counties SET name = 'Edited on the site' WHERE id = 'c-1'`);
  db.exec(`INSERT INTO leads (id, full_name, email, phone, description, consent_contact) VALUES ('l-site', 'Site Lead', 's@example.test', '+13105550000', 'x', 1)`);
  const late = { ...LEAD, id: "l-late", full_name: "Late Person", email: "late@example.com" };
  const { root } = fullExport({ leads: [LEAD, late] });

  const dry = makeDeps({ root, db });
  assert.equal((await run({ dryRun: true, target: "production", mode: "delta", deps: dry.deps })).outcome, "dry run");
  assert.ok(dry.log.includes("delta: 1 row(s) of the export are not in D1 yet, the rest are kept as they are"));
  assert.ok(dry.log.some((l) => /would insert 1 rows in 27 tables/.test(l)));
  assert.equal(count(db, "leads"), 2);

  const t = makeDeps({ root, db });
  const res = await run({ dryRun: false, target: "production", mode: "delta", deps: t.deps });
  assert.equal(res.outcome, "complete");
  assert.equal(count(db, "leads"), 3);
  assert.equal(db.prepare("SELECT full_name FROM leads WHERE id = 'l-late'").get().full_name, "Late Person");
  assert.equal(db.prepare("SELECT name FROM counties WHERE id = 'c-1'").get().name, "Edited on the site");
  assert.ok(t.log.includes("table leads: export 2, d1 3, in d1 yes, d1 only 1"));
  assert.ok(t.log.includes("table counties: export 2, d1 2, in d1 yes, d1 only 0"));
  assert.equal(t.log.at(-1), "copy complete");
});

test("delta keeps a file the site replaced and puts only the files the bucket lacks", async () => {
  const first = fullExport({ leads: [LEAD] });
  const db = memoryD1();
  const r2 = new Map();
  await run({ dryRun: false, target: "production", deps: makeDeps({ root: first.root, db, r2 }).deps });
  const [replaced, dropped] = [...r2.keys()];
  // after the switch: an admin replaces one image under the same name; the other is gone from the bucket
  r2.set(replaced, { body: Buffer.from("replaced on the site"), type: "image/png" });
  r2.delete(dropped);

  const t = makeDeps({ root: first.root, db, r2 });
  assert.equal((await run({ dryRun: false, target: "production", mode: "delta", deps: t.deps })).outcome, "complete");
  assert.equal(r2.get(replaced).body.toString(), "replaced on the site");
  assert.ok(r2.has(dropped));
  assert.equal(t.calls.r2Puts, 1);
  assert.ok(t.log.includes("delta: 1 file(s) put, 1 already in the bucket kept as they are"));
  assert.ok(t.log.includes("media: export 2, r2 2 (kept 1), in r2 yes"));
});

test("delta statements never update a row that is there", () => {
  const sql = upsertStatement("counties", { id: "c", slug: "s", name: "n", short_name: "sn" }, undefined, undefined, { insertOnly: true });
  assert.match(sql, /ON CONFLICT \("id"\) DO NOTHING;$/);
  assert.doesNotMatch(sql, /DO UPDATE/);
});

test("realDeps for production names mmg-law-production and mmg-law-media, never staging", () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-prod-"));
  const log = join(dir, "args.jsonl");
  const fake = join(dir, "fake-wrangler.cjs");
  writeFileSync(fake, `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");`);
  const real = realDeps(dir, "production", {}, { wrangler: [process.execPath, fake] });
  real.d1File(join(dir, "x.sql"));
  real.r2Put("a.png", join(dir, "x.sql"), "image/png");
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls[0].slice(0, 4), ["d1", "execute", "mmg-law-production", "--remote"]);
  assert.deepEqual(calls[1].slice(0, 4), ["r2", "object", "put", "mmg-law-media/a.png"]);
  assert.ok(!JSON.stringify(calls).includes("staging"));
});
