// OPS-430: the Supabase safety export, run against fakes. No network, no Cloudflare, no database.
// Run: node --test scripts/supabase-export/export.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BUCKET,
  EXPECTED_TABLES,
  ExportError,
  FRESH_HOURS,
  KEEP_EXPORTS,
  PAGE,
  STALE_HOURS,
  allowedRequest,
  bucketRefusal,
  countOf,
  makeClient,
  objectMissing,
  pruneExports,
  run,
  safeSegment,
  splitKept,
  splitParts,
  stampMs,
} from "./export.mjs";

const KEY = "service-role-key-SECRET-123";
const HOST = "https://fixture-project.supabase.co";
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const PRIVATE_DEV = ok("Public Development URL is disabled.");
const NO_DOMAINS = ok("");

// ---- fixtures: made-up rows, made-up files ----------------------------------------------------------------------

const EMAIL = "jane.doe.fixture@example.test";
const NOTE = "fixture-note-text-ZZZ";
const PATHS = ["folder/secret-name.webp", "top.pdf"];

function makeTables(extra = {}) {
  const t = {};
  for (const name of EXPECTED_TABLES)
    t[name] = [
      { id: `${name}-1`, label: `value-${name}` },
      { id: `${name}-2`, label: `value-${name}-b` },
    ];
  t.leads = [
    { id: "l1", email: EMAIL, note: NOTE },
    { id: "l2", email: "second@example.test", note: NOTE },
  ];
  return { ...t, ...extra };
}

/** A fake Supabase project behind a fetch function. Records every request as "METHOD path". */
function fakeSupabase({
  tables = makeTables(),
  down = false,
  countOffBy = 0,
  users = 3,
  buckets,
} = {}) {
  const seen = [];
  const bucketData = buckets ?? {
    "attorney-headshots": { "top.pdf": Buffer.from("pdf-bytes") },
    media: { "folder/secret-name.webp": Buffer.from("webp-bytes") },
  };
  const spec = {
    paths: {
      "/": {},
      "/rpc/some_fn": {},
      ...Object.fromEntries(Object.keys(tables).map((n) => [`/${n}`, {}])),
    },
    definitions: {},
  };
  for (const n of Object.keys(tables))
    spec.definitions[n] = {
      properties: {
        id: { description: "Note:\nThis is a Primary Key.<pk/>" },
        label: {},
      },
    };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    seen.push(`${init.method} ${u.pathname}${u.search}`);
    assert.equal(init.headers.apikey, KEY);
    const res = (body, status = 200, headers = {}) =>
      new Response(
        typeof body === "string" || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body),
        { status, headers },
      );
    if (down) return res("down", 503);
    if (u.pathname === "/rest/v1/") return res(spec);
    const m = /^\/rest\/v1\/(\w+)$/.exec(u.pathname);
    if (m && init.method === "GET") {
      const rows = tables[m[1]] ?? [];
      const offset = Number(u.searchParams.get("offset") ?? 0);
      const limit = Number(u.searchParams.get("limit") ?? 1000);
      const page = rows.slice(offset, offset + limit);
      const range = page.length
        ? `${offset}-${offset + page.length - 1}/${rows.length + countOffBy}`
        : `*/${rows.length + countOffBy}`;
      return res(page, 200, { "content-range": range });
    }
    if (u.pathname === "/auth/v1/admin/users") {
      const per = Number(u.searchParams.get("per_page"));
      const page = Number(u.searchParams.get("page"));
      const all = Array.from({ length: users }, (_, i) => ({
        id: `u${i}`,
        email: `user${i}@example.test`,
      }));
      return res({ users: all.slice((page - 1) * per, page * per) });
    }
    if (u.pathname === "/storage/v1/bucket")
      return res(Object.keys(bucketData).map((id) => ({ id, name: id })));
    const list = /^\/storage\/v1\/object\/list\/([^/]+)$/.exec(u.pathname);
    if (list && init.method === "POST") {
      const { prefix } = JSON.parse(init.body);
      const files = bucketData[list[1]];
      const items = new Map();
      for (const [name, buf] of Object.entries(files)) {
        if (prefix && !name.startsWith(`${prefix}/`)) continue;
        const rest = prefix ? name.slice(prefix.length + 1) : name;
        const [head, ...tail] = rest.split("/");
        items.set(
          head,
          tail.length
            ? { name: head, id: null, metadata: null }
            : { name: head, id: `id-${name}`, metadata: { size: buf.length } },
        );
      }
      return res([...items.values()]);
    }
    const dl = /^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/.exec(
      u.pathname,
    );
    if (dl)
      return res(
        bucketData[dl[1]][
          decodeURIComponent(dl[2])
            .split("/")
            .map((s) => s)
            .join("/")
        ],
      );
    return res("not found", 404);
  };
  return { fetchImpl, seen };
}

/** Fakes for everything run() calls. The R2 bucket is a Map keyed by the full bucket/key path. */
function fakeRun({
  dev = PRIVATE_DEV,
  domains = NO_DOMAINS,
  corruptKey,
  supabase = fakeSupabase(),
  store = new Map(),
  now = "2026-11-28T21:59:00Z",
  failDelete,
  failGet,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "export-test-"));
  const logs = [];
  const sleeps = [];
  const wranglerCalls = [];
  const deps = {
    dir,
    log: (l) => logs.push(l),
    now: () => new Date(now),
    sleep: async (ms) => void sleeps.push(ms),
    request: makeClient({
      baseUrl: HOST,
      key: KEY,
      fetchImpl: supabase.fetchImpl,
      sleep: async () => {},
    }),
    tar: ({ out, base, files }) => {
      writeFileSync(
        out,
        Buffer.concat(files.map((f) => readFileSync(join(base, f)))),
      );
      return { status: 0 };
    },
    wrangler: (args) => {
      wranglerCalls.push(args);
      const [, what, verb, target] = args;
      if (what === "bucket" && verb === "dev-url") return dev;
      if (what === "bucket" && verb === "domain") return domains;
      const file = args.includes("--file")
        ? args[args.indexOf("--file") + 1]
        : null;
      if (what === "object" && verb === "put") {
        store.set(target, readFileSync(file));
        return ok();
      }
      if (what === "object" && verb === "get") {
        // A read error that is not "not found": the object is there, the call failed.
        if (failGet && target.endsWith(failGet))
          return { status: 1, stdout: "", stderr: "fetch failed" };
        if (!store.has(target))
          return { status: 1, stdout: "", stderr: "not found" };
        if (args.includes("--pipe"))
          return ok(store.get(target).toString("utf8"));
        writeFileSync(
          file,
          corruptKey && target.endsWith(corruptKey)
            ? Buffer.from("corrupt")
            : store.get(target),
        );
        return ok();
      }
      if (what === "object" && verb === "delete") {
        if (failDelete && target.endsWith(failDelete))
          return { status: 1, stdout: "", stderr: "delete failed" };
        store.delete(target);
        return ok();
      }
      return { status: 1, stdout: "", stderr: "unexpected" };
    },
  };
  return {
    deps,
    dir,
    logs,
    sleeps,
    store,
    supabase,
    wranglerCalls,
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const calledSupabase = (f) => f.supabase.seen.length > 0;

// ---- the allow list and the client --------------------------------------------------------------------------------

test("the allow list lets through the five read paths and nothing else", () => {
  for (const [m, p] of [
    ["GET", "/rest/v1/"],
    ["GET", "/rest/v1/leads?select=*&limit=500"],
    ["GET", "/auth/v1/admin/users?page=1&per_page=200"],
    ["GET", "/storage/v1/bucket"],
    ["GET", "/storage/v1/object/authenticated/media/folder/a%20b.webp"],
    ["POST", "/storage/v1/object/list/media"],
  ]) {
    assert.equal(allowedRequest(m, p), true, `${m} ${p}`);
  }
  for (const [m, p] of [
    ["PATCH", "/rest/v1/leads?id=eq.1"],
    ["DELETE", "/rest/v1/leads?id=eq.1"],
    ["PUT", "/storage/v1/object/media/x"],
    ["POST", "/rest/v1/leads"],
    ["POST", "/rest/v1/rpc/bump_rate_limit"],
    ["GET", "/rest/v1/rpc/bump_rate_limit"],
    ["GET", "/auth/v1/admin/users/abc"],
    ["POST", "/auth/v1/admin/users"],
    ["GET", "/auth/v1/user"],
    ["GET", "/storage/v1/object/authenticated/media/../../etc"],
    ["DELETE", "/storage/v1/object/media/x"],
  ]) {
    assert.equal(allowedRequest(m, p), false, `${m} ${p}`);
  }
});

test("the client refuses a PATCH, a DELETE and a POST to /rest/v1/ before any byte is sent", async () => {
  let sent = 0;
  const request = makeClient({
    baseUrl: HOST,
    key: KEY,
    fetchImpl: async () => void sent++,
    sleep: async () => {},
  });
  await assert.rejects(
    request("PATCH", "/rest/v1/leads?id=eq.1", { body: { x: 1 } }),
    /refused: PATCH request outside the read-only allow list/,
  );
  await assert.rejects(
    request("DELETE", "/rest/v1/leads?id=eq.1"),
    /refused: DELETE request/,
  );
  await assert.rejects(
    request("POST", "/rest/v1/leads", { body: { x: 1 } }),
    /refused: POST request/,
  );
  assert.equal(sent, 0);
});

test("the client retries a 5xx and a network error, stops at once on a 4xx, and its errors carry no host or key", async () => {
  let n = 0;
  const flaky = makeClient({
    baseUrl: HOST,
    key: KEY,
    sleep: async () => {},
    fetchImpl: async () => {
      n++;
      if (n === 1) return new Response("x", { status: 503 });
      if (n === 2) throw new Error(`socket closed ${HOST} ${KEY}`);
      return new Response("[]", { status: 200 });
    },
  });
  assert.equal((await flaky("GET", "/rest/v1/leads")).status, 200);
  assert.equal(n, 3);
  let m = 0;
  const denied = makeClient({
    baseUrl: HOST,
    key: KEY,
    sleep: async () => {},
    fetchImpl: async () => (m++, new Response("no", { status: 401 })),
  });
  await assert.rejects(
    denied("GET", "/rest/v1/leads"),
    (e) =>
      e instanceof ExportError && e.message === "request failed (status 401)",
  );
  assert.equal(m, 1);
  const dead = makeClient({
    baseUrl: HOST,
    key: KEY,
    sleep: async () => {},
    fetchImpl: async () => {
      throw new Error(`down ${HOST} ${KEY}`);
    },
  });
  await assert.rejects(
    dead("GET", "/rest/v1/leads"),
    (e) =>
      /request failed \(network error, 3 tries\)/.test(e.message) &&
      !e.message.includes(KEY) &&
      !e.message.includes("supabase.co"),
  );
});

// ---- the bucket guard --------------------------------------------------------------------------------------------

test("a public bucket, a connected domain, a missing bucket and an unreadable answer are each refused", () => {
  assert.equal(
    bucketRefusal({ devUrl: PRIVATE_DEV, domains: NO_DOMAINS }),
    null,
  );
  assert.equal(
    bucketRefusal({
      devUrl: PRIVATE_DEV,
      domains: ok("There are no custom domains connected to this bucket."),
    }),
    null,
  );
  assert.match(
    bucketRefusal({
      devUrl: ok("Public Development URL: https://pub-123.r2.dev (enabled)"),
      domains: NO_DOMAINS,
    }),
    /is public \(r2\.dev/,
  );
  assert.match(
    bucketRefusal({
      devUrl: ok("Public access is enabled"),
      domains: NO_DOMAINS,
    }),
    /is public/,
  );
  assert.match(
    bucketRefusal({
      devUrl: PRIVATE_DEV,
      domains: ok("domain: files.example.com\nenabled: true"),
    }),
    /is public \(custom domain\)/,
  );
  assert.equal(
    bucketRefusal({
      devUrl: {
        status: 1,
        stdout: "",
        stderr: "The specified bucket does not exist. [code: 10006]",
      },
      domains: NO_DOMAINS,
    }),
    `refused: bucket ${BUCKET} not found`,
  );
  assert.match(
    bucketRefusal({
      devUrl: { status: 1, stdout: "", stderr: "boom" },
      domains: NO_DOMAINS,
    }),
    /could not read whether/,
  );
  assert.match(
    bucketRefusal({ devUrl: ok("something unexpected"), domains: NO_DOMAINS }),
    /could not read whether/,
  );
  assert.match(
    bucketRefusal({
      devUrl: PRIVATE_DEV,
      domains: { status: 1, stdout: "", stderr: "boom" },
    }),
    /could not read whether/,
  );
});

test("a missing bucket stops the run with the exact refusal, before Supabase is touched", async () => {
  const f = fakeRun({
    dev: {
      status: 1,
      stdout: "",
      stderr: "The specified bucket does not exist [code: 10006]",
    },
  });
  await assert.rejects(
    run({ mode: "export", event: "schedule", deps: f.deps }),
    { message: "refused: bucket mmg-law-supabase-export not found" },
  );
  assert.equal(calledSupabase(f), false);
  f.done();
});

test("a public bucket stops the run before Supabase is touched", async () => {
  const f = fakeRun({
    dev: ok("Public Development URL: https://pub-1.r2.dev enabled"),
  });
  await assert.rejects(
    run({ mode: "export", event: "workflow_dispatch", deps: f.deps }),
    /refused: mmg-law-supabase-export is public/,
  );
  assert.equal(calledSupabase(f), false);
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "put").length, 0);
  f.done();
});

// ---- the export ----------------------------------------------------------------------------------------------------

const PFX = `${BUCKET}/exports/20261128T215900Z`;

test("a full fixture export ends with the success line, 27 of 27 tables, and writes the manifest and pointer last", async () => {
  const f = fakeRun();
  const res = await run({ mode: "export", event: "schedule", deps: f.deps });
  assert.equal(res.outcome, "complete");
  assert.equal(
    f.logs.at(-1),
    "export complete: exports/20261128T215900Z/ tables 27 of 27, rows 54, auth users 3 (hashes no), files 2 (attorney-headshots 1, media 1), read back ok",
  );
  assert.match(
    f.logs.join("\n"),
    /tables 27 listed, 27 expected from migrations/,
  );
  const keys = [...f.store.keys()];
  for (const t of EXPECTED_TABLES)
    assert.ok(keys.includes(`${PFX}/tables/${t}.json`), t);
  for (const k of [
    "auth-users.json",
    "storage-media-part-001.tar.gz",
    "storage-media-index.json",
    "storage-attorney-headshots-part-001.tar.gz",
    "manifest.json",
  ])
    assert.ok(keys.includes(`${PFX}/${k}`), k);
  // the pointer is the very last write, the manifest the one before it
  const puts = f.wranglerCalls.filter((c) => c[2] === "put").map((c) => c[3]);
  // The manifest, then the pointer; the index of kept exports (MMG-12) only after both.
  assert.equal(puts.at(-1), `${BUCKET}/exports/index.json`);
  assert.equal(puts.at(-2), `${BUCKET}/exports/latest-complete.json`);
  assert.equal(puts.at(-3), `${PFX}/manifest.json`);
  assert.ok(
    f.wranglerCalls
      .filter((c) => c[2] === "put")
      .every((c) => c.includes("--remote")),
  );
  const manifest = JSON.parse(f.store.get(`${PFX}/manifest.json`));
  assert.equal(manifest.auth.hashes, false);
  assert.equal(manifest.auth.users, 3);
  assert.equal(manifest.rows, 54);
  assert.equal(manifest.tables.items.length, 27);
  assert.deepEqual(
    manifest.storage.map((s) => [s.bucket, s.files]),
    [
      ["attorney-headshots", 1],
      ["media", 1],
    ],
  );
  assert.equal(
    JSON.parse(f.store.get(`${BUCKET}/exports/latest-complete.json`)).stamp,
    "20261128T215900Z",
  );
  // the table file really holds the rows
  assert.equal(
    JSON.parse(f.store.get(`${PFX}/tables/leads.json`))[0].email,
    EMAIL,
  );
  f.done();
});

test("the log carries no row value, email, object path, host or key", async () => {
  const f = fakeRun();
  await run({ mode: "export", event: "schedule", deps: f.deps });
  const out = f.logs.join("\n");
  for (const secret of [
    EMAIL,
    NOTE,
    "second@example.test",
    "user0@example.test",
    ...PATHS,
    "secret-name",
    KEY,
    "fixture-project",
    "supabase.co",
    "value-leads",
  ])
    assert.ok(!out.includes(secret), secret);
  f.done();
});

test("a table larger than one page is read in pages and equals its exact count", async () => {
  const big = Array.from({ length: PAGE * 2 + 203 }, (_, i) => ({
    id: `r${i}`,
    label: "x",
  }));
  const supabase = fakeSupabase({ tables: makeTables({ audit_log: big }) });
  const f = fakeRun({ supabase });
  await run({ mode: "export", event: "workflow_dispatch", deps: f.deps });
  assert.equal(
    supabase.seen.filter((s) => s.startsWith("GET /rest/v1/audit_log?")).length,
    3,
  );
  assert.equal(
    JSON.parse(f.store.get(`${PFX}/tables/audit_log.json`)).length,
    PAGE * 2 + 203,
  );
  assert.match(
    f.logs.join("\n"),
    new RegExp(
      `table audit_log: ${PAGE * 2 + 203} rows, ${PAGE * 2 + 203} read`,
    ),
  );
  // ordered by the primary key read from the table list
  assert.ok(supabase.seen.some((s) => /audit_log\?.*order=id\.asc/.test(s)));
  f.done();
});

test("a count that does not equal the rows read fails the run and writes no manifest and no pointer", async () => {
  const f = fakeRun({ supabase: fakeSupabase({ countOffBy: 1 }) });
  await assert.rejects(
    run({ mode: "export", event: "schedule", deps: f.deps }),
    /count mismatch on [a-z_]+: counted 3, read 2/,
  );
  assert.ok(
    ![...f.store.keys()].some(
      (k) => k.endsWith("manifest.json") || k.endsWith("latest-complete.json"),
    ),
  );
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "put").length, 0);
  f.done();
});

test("a read-back that differs fails the run and writes no manifest and no pointer", async () => {
  const f = fakeRun({ corruptKey: "tables/leads.json" });
  await assert.rejects(
    run({ mode: "export", event: "schedule", deps: f.deps }),
    /the read-back failed for 1 file/,
  );
  assert.ok(f.logs.includes("read back tables/leads.json: equal no"));
  assert.ok(
    ![...f.store.keys()].some(
      (k) => k.endsWith("manifest.json") || k.endsWith("latest-complete.json"),
    ),
  );
  assert.ok(!f.logs.some((l) => l.startsWith("export complete")));
  f.done();
});

test("a failed manifest read-back leaves no pointer", async () => {
  const f = fakeRun({ corruptKey: "manifest.json" });
  await assert.rejects(
    run({ mode: "export", event: "schedule", deps: f.deps }),
    /the read-back failed for manifest\.json/,
  );
  assert.ok(!f.store.has(`${BUCKET}/exports/latest-complete.json`));
  f.done();
});

// ---- idle, probe, preflight ------------------------------------------------------------------------------------

test("a scheduled run prints 'already complete' and reads nothing from Supabase; a forced or hand run does not stop", async () => {
  const store = new Map([
    [
      `${BUCKET}/exports/latest-complete.json`,
      Buffer.from(
        JSON.stringify({
          stamp: "20261128T180000Z",
          manifest: "exports/20261128T180000Z/manifest.json",
        }),
      ),
    ],
  ]);
  const f = fakeRun({ store });
  const res = await run({ mode: "export", event: "schedule", deps: f.deps });
  assert.equal(res.outcome, "already complete");
  // The fake clock is 2026-11-28 21:59 UTC: this export is under 4 hours old.
  assert.equal(
    f.logs.at(-1),
    "already complete: exports/20261128T180000Z/ is 3 hours old, the next export is due at 24",
  );
  assert.equal(calledSupabase(f), false);
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "put").length, 0);
  f.done();

  for (const [event, force] of [
    ["schedule", "yes"],
    ["workflow_dispatch", "no"],
  ]) {
    const g = fakeRun({ store: new Map(store) });
    const r = await run({ mode: "export", event, force, deps: g.deps });
    assert.equal(r.outcome, "complete", `${event} ${force}`);
    g.done();
  }
});

test("a pointer that cannot be read is not a complete export", async () => {
  const store = new Map([
    [`${BUCKET}/exports/latest-complete.json`, Buffer.from("{ not json")],
  ]);
  const f = fakeRun({ store });
  assert.equal(
    (await run({ mode: "export", event: "schedule", deps: f.deps })).outcome,
    "complete",
  );
  f.done();
  const g = fakeRun({
    store: new Map([
      [
        `${BUCKET}/exports/latest-complete.json`,
        Buffer.from(JSON.stringify({ stamp: "../../etc" })),
      ],
    ]),
  });
  assert.equal(
    (await run({ mode: "export", event: "schedule", deps: g.deps })).outcome,
    "complete",
  );
  g.done();
});

test("a database that answers neither probe ends the run with exit 0 text, 30 seconds apart, and uploads nothing", async () => {
  const f = fakeRun({ supabase: fakeSupabase({ down: true }) });
  const res = await run({ mode: "export", event: "schedule", deps: f.deps });
  assert.equal(res.outcome, "database not answering");
  assert.equal(f.logs.at(-1), "database not answering, no export this run");
  assert.deepEqual(f.sleeps, [30_000]);
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "put").length, 0);
  f.done();
});

test("preflight counts tables, users and files, uploads nothing and downloads no object", async () => {
  const f = fakeRun();
  const res = await run({
    mode: "preflight",
    event: "workflow_dispatch",
    deps: f.deps,
  });
  assert.equal(res.outcome, "preflight");
  assert.equal(res.rowTotal, 54);
  assert.equal(res.users, 3);
  assert.equal(res.files, 2);
  assert.equal(f.logs.at(-1), "preflight: nothing uploaded");
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "put").length, 0);
  assert.equal(
    f.supabase.seen.filter((s) => s.includes("/object/authenticated/")).length,
    0,
  );
  assert.match(f.logs.join("\n"), /table leads: 2 rows/);
  f.done();
});

test("nothing the run sends to Supabase is anything but a GET or the Storage list POST", async () => {
  const f = fakeRun();
  await run({ mode: "export", event: "schedule", deps: f.deps });
  assert.ok(f.supabase.seen.length > 30);
  for (const s of f.supabase.seen)
    assert.ok(
      /^GET /.test(s) || /^POST \/storage\/v1\/object\/list\//.test(s),
      s,
    );
  f.done();
});

test("an unknown mode is refused before anything is called", async () => {
  const f = fakeRun();
  await assert.rejects(
    run({ mode: "wipe", event: "workflow_dispatch", deps: f.deps }),
    /refused: unknown mode "wipe"/,
  );
  assert.equal(f.wranglerCalls.length, 0);
  f.done();
});

test("the table list names tables listed but not expected, and expected but not listed", async () => {
  const tables = makeTables({ surprise_table: [{ id: "s1", label: "x" }] });
  delete tables.redirects;
  const f = fakeRun({ supabase: fakeSupabase({ tables }) });
  await run({ mode: "preflight", event: "workflow_dispatch", deps: f.deps });
  const out = f.logs.join("\n");
  assert.match(out, /tables 27 listed, 27 expected/);
  assert.match(out, /tables expected but not listed: redirects/);
  assert.match(out, /tables listed but not expected: surprise_table/);
  f.done();
});

// ---- small functions ---------------------------------------------------------------------------------------------

test("countOf reads the exact count and refuses an answer without one", () => {
  assert.equal(countOf("0-499/1234"), 1234);
  assert.equal(countOf("*/0"), 0);
  assert.throws(() => countOf(null), /no exact count/);
  assert.throws(() => countOf("0-499/*"), /no exact count/);
});

test("splitParts keeps each part under the limit and refuses one object above it", () => {
  const parts = splitParts(
    [
      { file: "a", bytes: 60 },
      { file: "b", bytes: 60 },
      { file: "c", bytes: 30 },
      { file: "d", bytes: 100 },
    ],
    100,
  );
  assert.deepEqual(
    parts.map((p) => p.map((f) => f.file)),
    [["a"], ["b", "c"], ["d"]],
  );
  assert.deepEqual(splitParts([], 100), []);
  assert.throws(
    () => splitParts([{ file: "big", bytes: 101 }], 100),
    /one Storage object is above 250 MiB/,
  );
});

test("a storage name cannot climb out of its folder", () => {
  assert.equal(safeSegment(".."), "%2E%2E");
  assert.equal(safeSegment("."), "%2E");
  assert.equal(safeSegment(""), "%00");
  assert.equal(safeSegment("a\\b"), "a%5Cb");
  assert.equal(safeSegment("photo..png"), "photo..png");
});

test("the real tar packs a list read from stdin and lists it back", () => {
  const base = mkdtempSync(join(tmpdir(), "tar-test-"));
  mkdirSync(join(base, "objects", "folder"), { recursive: true });
  writeFileSync(join(base, "objects", "a.txt"), "a");
  writeFileSync(join(base, "objects", "folder", "b.txt"), "b");
  const out = join(base, "x.tar.gz");
  const r = spawnSync("tar", ["-czf", out, "-C", base, "-T", "-"], {
    input: "objects/a.txt\nobjects/folder/b.txt",
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  const list = spawnSync("tar", ["-tzf", out], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .sort();
  assert.deepEqual(list, ["objects/a.txt", "objects/folder/b.txt"]);
  assert.ok(existsSync(out));
  rmSync(base, { recursive: true, force: true });
});

// ---- the command line ----------------------------------------------------------------------------------------------

test("the command line refuses missing variables and a non-https address before any call, and never prints the key", () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "export.mjs");
  const base = {
    PATH: process.env.PATH,
    MODE: "export",
    EVENT: "workflow_dispatch",
  };
  const a = spawnSync(process.execPath, [script], {
    env: base,
    encoding: "utf8",
  });
  assert.equal(a.status, 1);
  assert.match(a.stderr, /refused: NEXT_PUBLIC_SUPABASE_URL is not set/);
  const b = spawnSync(process.execPath, [script], {
    env: {
      ...base,
      NEXT_PUBLIC_SUPABASE_URL: "http://fixture.example",
      SUPABASE_SERVICE_ROLE_KEY: KEY,
      CLOUDFLARE_API_TOKEN: "t",
      CLOUDFLARE_ACCOUNT_ID: "a",
    },
    encoding: "utf8",
  });
  assert.equal(b.status, 1);
  assert.match(
    b.stderr,
    /refused: NEXT_PUBLIC_SUPABASE_URL is not an https address/,
  );
  assert.doesNotMatch(
    `${a.stdout}${a.stderr}${b.stdout}${b.stderr}`,
    new RegExp(KEY),
  );
});

// ---- MMG-12: a time based idle check, the 7 newest kept, a stale backup fails ----------------------------------

const pointerFor = (stamp) =>
  Buffer.from(
    JSON.stringify({ stamp, manifest: `exports/${stamp}/manifest.json` }),
  );

/** A complete export as the bucket holds it: two objects and a manifest that names them. */
function seedExport(store, stamp, names = ["tables/leads.json", "auth-users.json"]) {
  for (const n of names)
    store.set(`${BUCKET}/exports/${stamp}/${n}`, Buffer.from(`data ${stamp} ${n}`));
  store.set(
    `${BUCKET}/exports/${stamp}/manifest.json`,
    Buffer.from(JSON.stringify({ stamp, objects: names.map((name) => ({ name })) })),
  );
}

test("stampMs reads a stamp as UTC and refuses anything else", () => {
  assert.equal(stampMs("20261128T215900Z"), Date.parse("2026-11-28T21:59:00Z"));
  for (const bad of ["", "2026-11-28", "20261128T2159Z", null, 7, "../x"])
    assert.equal(stampMs(bad), null);
});

test("a scheduled run exports again once the newest complete export is 24 hours old", async () => {
  assert.equal(FRESH_HOURS, 24);
  const stamp = "20261128T180000Z";
  // 23 hours 59 minutes old: still fresh, nothing is read from Supabase.
  const young = fakeRun({
    store: new Map([[`${BUCKET}/exports/latest-complete.json`, pointerFor(stamp)]]),
    now: "2026-11-29T17:59:00Z",
  });
  const idle = await run({ mode: "export", event: "schedule", deps: young.deps });
  assert.equal(idle.outcome, "already complete");
  assert.equal(calledSupabase(young), false);
  young.done();

  // 24 hours old: the idle rule no longer stops it (this is the Nov 29 snapshot that stopped every run).
  const due = fakeRun({
    store: new Map([[`${BUCKET}/exports/latest-complete.json`, pointerFor(stamp)]]),
    now: "2026-11-29T18:00:00Z",
  });
  const res = await run({ mode: "export", event: "schedule", deps: due.deps });
  assert.equal(res.outcome, "complete");
  assert.equal(res.stamp, "20261129T180000Z");
  assert.equal(
    JSON.parse(due.store.get(`${BUCKET}/exports/latest-complete.json`)).stamp,
    "20261129T180000Z",
  );
  assert.ok(
    due.logs.includes(`newest complete export: exports/${stamp}/, 24 hours old`),
  );
  due.done();
});

test("a run that cannot export fails loudly when the newest complete export is over 48 hours old", async () => {
  assert.equal(STALE_HOURS, 48);
  const stamp = "20261129T191322Z";
  const store = () =>
    new Map([[`${BUCKET}/exports/latest-complete.json`, pointerFor(stamp)]]);

  // A week old and the database is down: red, with the age in the message.
  const stale = fakeRun({
    store: store(),
    supabase: fakeSupabase({ down: true }),
    now: "2026-12-06T10:22:00Z",
  });
  await assert.rejects(
    run({ mode: "export", event: "schedule", deps: stale.deps }),
    (err) =>
      err instanceof ExportError &&
      /database not answering and the newest complete export is 159 hours old \(limit 48\): the backup is stale/.test(
        err.message,
      ),
  );
  assert.equal(stale.wranglerCalls.filter((c) => c[2] === "put").length, 0);
  stale.done();

  // 30 hours old and the database is down: due, but not stale yet. Quiet, as before.
  const recent = fakeRun({
    store: store(),
    supabase: fakeSupabase({ down: true }),
    now: "2026-12-01T01:30:00Z",
  });
  const res = await run({ mode: "export", event: "schedule", deps: recent.deps });
  assert.equal(res.outcome, "database not answering");
  assert.equal(recent.logs.at(-1), "database not answering, no export this run");
  recent.done();

  // No export at all yet and the database is down: nothing to call stale, as before.
  const none = fakeRun({
    supabase: fakeSupabase({ down: true }),
    now: "2026-12-06T10:22:00Z",
  });
  assert.equal(
    (await run({ mode: "export", event: "schedule", deps: none.deps })).outcome,
    "database not answering",
  );
  none.done();
});

test("splitKept keeps the 7 newest stamps and ignores what is not a stamp", () => {
  assert.equal(KEEP_EXPORTS, 7);
  const stamps = Array.from({ length: 9 }, (_, i) => `2026120${i + 1}T000000Z`);
  const { drop, kept } = splitKept([...stamps].reverse().concat("nonsense", stamps[3]));
  assert.deepEqual(drop, stamps.slice(0, 2));
  assert.deepEqual(kept, stamps.slice(2));
  assert.deepEqual(splitKept(stamps.slice(0, 7)).drop, []);
});

test("a complete export keeps the 7 newest and deletes the oldest, objects first and its manifest last", async () => {
  const store = new Map();
  const old = Array.from({ length: 7 }, (_, i) => `2026112${i + 1}T000000Z`); // Nov 21 to Nov 27
  for (const s of old) seedExport(store, s);
  store.set(`${BUCKET}/exports/index.json`, Buffer.from(JSON.stringify({ stamps: old })));
  store.set(`${BUCKET}/exports/latest-complete.json`, pointerFor(old.at(-1)));

  const f = fakeRun({ store, now: "2026-11-28T21:59:00Z" });
  const res = await run({ mode: "export", event: "schedule", deps: f.deps });
  assert.equal(res.outcome, "complete");

  // The oldest is gone, every object and the manifest; the other six and the new one are whole.
  assert.deepEqual(
    [...store.keys()].filter((k) => k.includes(`exports/${old[0]}/`)),
    [],
  );
  for (const s of old.slice(1)) {
    assert.ok(store.has(`${BUCKET}/exports/${s}/manifest.json`), s);
    assert.ok(store.has(`${BUCKET}/exports/${s}/tables/leads.json`), s);
  }
  assert.ok(store.has(`${BUCKET}/exports/20261128T215900Z/manifest.json`));
  assert.deepEqual(JSON.parse(store.get(`${BUCKET}/exports/index.json`)).stamps, [
    ...old.slice(1),
    "20261128T215900Z",
  ]);
  const deletes = f.wranglerCalls.filter((c) => c[2] === "delete").map((c) => c[3]);
  assert.equal(deletes.at(-1), `${BUCKET}/exports/${old[0]}/manifest.json`);
  assert.equal(deletes.length, 3);
  // Nothing is deleted before the new export's pointer is written.
  const firstDelete = f.wranglerCalls.findIndex((c) => c[2] === "delete");
  const pointerPut = f.wranglerCalls.findIndex(
    (c) => c[2] === "put" && c[3] === `${BUCKET}/exports/latest-complete.json`,
  );
  assert.ok(pointerPut >= 0 && firstDelete > pointerPut);
  assert.ok(f.logs.includes(`prune: deleted exports/${old[0]}/ (2 objects)`));
  assert.match(f.logs.at(-1), /^export complete: /);
  f.done();
});

test("the first run with no index starts it from the export the pointer named, and deletes nothing", async () => {
  const store = new Map();
  seedExport(store, "20261128T180000Z");
  store.set(`${BUCKET}/exports/latest-complete.json`, pointerFor("20261128T180000Z"));
  const f = fakeRun({ store, now: "2026-11-30T09:00:00Z" });
  await run({ mode: "export", event: "schedule", deps: f.deps });
  assert.deepEqual(JSON.parse(store.get(`${BUCKET}/exports/index.json`)).stamps, [
    "20261128T180000Z",
    "20261130T090000Z",
  ]);
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "delete").length, 0);
  assert.ok(store.has(`${BUCKET}/exports/20261128T180000Z/manifest.json`));
  f.done();
});

test("a delete that fails keeps the old export in the index and never fails the good export", async () => {
  const store = new Map();
  const old = Array.from({ length: 7 }, (_, i) => `2026112${i + 1}T000000Z`);
  for (const s of old) seedExport(store, s);
  store.set(`${BUCKET}/exports/index.json`, Buffer.from(JSON.stringify({ stamps: old })));
  const f = fakeRun({ store, failDelete: `${old[0]}/auth-users.json` });
  const res = await run({ mode: "export", event: "workflow_dispatch", force: "yes", deps: f.deps });
  assert.equal(res.outcome, "complete");
  // The manifest stays, so the next run can still name what is left.
  assert.ok(store.has(`${BUCKET}/exports/${old[0]}/manifest.json`));
  assert.ok(store.has(`${BUCKET}/exports/${old[0]}/auth-users.json`));
  assert.ok(JSON.parse(store.get(`${BUCKET}/exports/index.json`)).stamps.includes(old[0]));
  assert.ok(f.logs.includes(`prune: exports/${old[0]}/ not fully deleted, the next run tries again`));
  f.done();
});

test("pruneExports never deletes outside an old export's folder, and never the export just made", () => {
  const store = new Map();
  const old = Array.from({ length: 7 }, (_, i) => `2026112${i + 1}T000000Z`);
  for (const s of old) seedExport(store, s);
  // A manifest that names a path outside its folder: that export is left alone.
  store.set(
    `${BUCKET}/exports/${old[0]}/manifest.json`,
    Buffer.from(JSON.stringify({ objects: [{ name: "../20261127T000000Z/manifest.json" }] })),
  );
  store.set(`${BUCKET}/exports/index.json`, Buffer.from(JSON.stringify({ stamps: old })));
  const f = fakeRun({ store });
  seedExport(store, "20261128T215900Z");
  pruneExports({
    wrangler: f.deps.wrangler,
    dir: f.dir,
    log: f.deps.log,
    stamp: "20261128T215900Z",
    previous: old.at(-1),
  });
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "delete").length, 0);
  for (const s of [...old, "20261128T215900Z"])
    assert.ok(store.has(`${BUCKET}/exports/${s}/manifest.json`), s);
  assert.ok(
    f.logs.includes(`prune: exports/${old[0]}/ left in place, its manifest names an unexpected object`),
  );
  f.done();
});

// Codex review on MMG-12: a read that fails is not "not there".
test("objectMissing is true only for wrangler's not found answers", () => {
  for (const stderr of ["The specified key does not exist.", "not found", "NoSuchKey", "HTTP 404"])
    assert.equal(objectMissing({ status: 1, stdout: "", stderr }), true, stderr);
  for (const stderr of ["fetch failed", "timeout", "Authentication error [code: 10000]", ""])
    assert.equal(objectMissing({ status: 1, stdout: "", stderr }), false, stderr);
});

test("an index that cannot be read is left untouched: nothing pruned, nothing overwritten, the export still good", async () => {
  const store = new Map();
  const old = Array.from({ length: 7 }, (_, i) => `2026112${i + 1}T000000Z`);
  for (const s of old) seedExport(store, s);
  const index = Buffer.from(JSON.stringify({ stamps: old }));
  store.set(`${BUCKET}/exports/index.json`, index);
  store.set(`${BUCKET}/exports/latest-complete.json`, pointerFor(old.at(-1)));

  const f = fakeRun({ store, failGet: "exports/index.json" });
  const res = await run({ mode: "export", event: "schedule", deps: f.deps });
  assert.equal(res.outcome, "complete");
  // The index still lists all seven older exports, byte for byte.
  assert.equal(store.get(`${BUCKET}/exports/index.json`), index);
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "delete").length, 0);
  assert.equal(
    f.wranglerCalls.filter((c) => c[2] === "put" && c[3].endsWith("exports/index.json")).length,
    0,
  );
  for (const s of old) assert.ok(store.has(`${BUCKET}/exports/${s}/manifest.json`), s);
  assert.ok(
    f.logs.includes("prune: the index of exports could not be read, nothing pruned and the index left as it is"),
  );
  f.done();

  // An index that is there but is not JSON is left alone the same way.
  const g = fakeRun({ store: new Map([[`${BUCKET}/exports/index.json`, Buffer.from("{")]]) });
  pruneExports({ wrangler: g.deps.wrangler, dir: g.dir, log: g.deps.log, stamp: "20261128T215900Z" });
  assert.equal(g.store.get(`${BUCKET}/exports/index.json`).toString(), "{");
  g.done();
});

test("an old export whose manifest cannot be read stays in the index for the next run", async () => {
  const store = new Map();
  const old = Array.from({ length: 7 }, (_, i) => `2026112${i + 1}T000000Z`);
  for (const s of old) seedExport(store, s);
  store.set(`${BUCKET}/exports/index.json`, Buffer.from(JSON.stringify({ stamps: old })));

  const f = fakeRun({ store, failGet: `${old[0]}/manifest.json` });
  const res = await run({ mode: "export", event: "workflow_dispatch", force: "yes", deps: f.deps });
  assert.equal(res.outcome, "complete");
  assert.equal(f.wranglerCalls.filter((c) => c[2] === "delete").length, 0);
  assert.ok(store.has(`${BUCKET}/exports/${old[0]}/tables/leads.json`));
  assert.deepEqual(JSON.parse(store.get(`${BUCKET}/exports/index.json`)).stamps, [
    ...old,
    "20261128T215900Z",
  ]);
  assert.ok(
    f.logs.includes(`prune: the manifest of exports/${old[0]}/ could not be read, the next run tries again`),
  );
  f.done();

  // A manifest that really is gone (pruned before) drops out of the index, as before.
  const gone = new Map(store);
  for (const k of [...gone.keys()]) if (k.includes(`exports/${old[0]}/`)) gone.delete(k);
  const g = fakeRun({ store: gone, now: "2026-11-29T22:00:00Z" });
  await run({ mode: "export", event: "workflow_dispatch", force: "yes", deps: g.deps });
  assert.ok(!JSON.parse(gone.get(`${BUCKET}/exports/index.json`)).stamps.includes(old[0]));
  g.done();
});
