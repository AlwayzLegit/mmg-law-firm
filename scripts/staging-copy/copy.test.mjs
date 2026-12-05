// Tests for the staging copy tool (OPS-466). Run with: node --test scripts/staging-copy/copy.test.mjs
// Fixtures only: a made-up export, an in-memory SQLite built from the real migrations/d1 files, and fake R2 calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  CopyError,
  STAGING_BUCKET,
  STAGING_DB,
  contentTypeOf,
  d1Cause,
  encodeValue,
  loadOrder,
  packStatements,
  getWithRetry,
  pkQuery,
  r2KeyOf,
  realDeps,
  run,
  scrubTail,
  sqlLiteral,
  upsertStatement,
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

test("any target but staging is refused", async () => {
  await assert.rejects(run({ dryRun: true, target: "production", deps: {} }), /refused: staging only/);
  await assert.rejects(run({ dryRun: true, target: "supabase", deps: {} }), /refused: staging only/);
  assert.equal(STAGING_DB, "mmg-law-staging");
  assert.equal(STAGING_BUCKET, "mmg-law-media-staging");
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

test("pkQuery builds one SELECT for every table with the key as text", () => {
  const q = pkQuery(["counties", "cities"]);
  assert.match(q, /SELECT 'counties' AS t, CAST\("id" AS TEXT\) AS k FROM "counties" UNION ALL SELECT 'cities'/);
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
