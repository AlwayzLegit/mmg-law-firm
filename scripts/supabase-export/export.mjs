// The safety export of MMG Law's Supabase project (OPS-430, part of OPS-353, the move off Supabase).
//
//   MODE=preflight node scripts/supabase-export/export.mjs   read and count, upload NOTHING (the default)
//   MODE=export    node scripts/supabase-export/export.mjs   read everything, upload to R2, read each file back
//
// Started by .github/workflows/supabase-export.yml, from main only: every 2 hours on a schedule and by hand.
// A scheduled run ends at once with "already complete" only when a complete export from the last 24 hours is
// in the bucket (MMG-12). Before, any complete export stopped it for good, so one snapshot was the only copy
// and it went stale. Now there is a fresh export about once a day, the 7 newest are kept (older ones are
// deleted after a new one is complete), and a run that cannot export while the newest is over 48 hours old
// FAILS, so a stale backup is seen in the run list.
//
// Order: (a) the R2 bucket mmg-law-supabase-export must exist and must not be public, before Supabase is
// touched; (b) idle check; (c) probe the database twice; (d) every public table as JSON, paged, with an exact
// count to compare against; (e) the Auth users; (f) every Storage bucket's files in tar.gz parts under 300 MiB;
// (g) upload everything and read each file back (size and sha256); (h) only then manifest.json and, last,
// latest-complete.json. A run that stops before (h) writes no manifest and no pointer.
//
// READ-ONLY BY CONSTRUCTION. The HTTP client only sends the requests on the allow list in allowedRequest().
// Nothing here writes to Supabase. The only deletes are in the R2 bucket: the objects of an export that is
// no longer among the 7 newest, named by that export's own manifest.
//
// The repo is public, so this log is public: it prints table and bucket names (already in the repo), counts,
// sizes, the first 12 characters of a checksum, and yes or no. Never a row value, email, file path, host or key.
// The keys travel in the environment, never argv.
//
// Auth password hashes are NOT in the export: the Admin API never returns them and no secret the repo holds
// reaches the auth schema. The manifest says "hashes: false". OPS-365's import already sends a user without a
// hash a new invite.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const BUCKET = "mmg-law-supabase-export";
export const MAX_BYTES = 300 * 1024 * 1024; // wrangler's single object limit
export const PART_BYTES = 250 * 1024 * 1024; // uncompressed bytes per tar part, so a gzip part stays under MAX_BYTES
export const PAGE = 500;
export const AUTH_PAGE = 200;

const HOUR_MS = 60 * 60 * 1000;
/** A scheduled run skips the export while the newest complete one is younger than this. */
export const FRESH_HOURS = 24;
/** A run that cannot export fails when the newest complete export is older than this. */
export const STALE_HOURS = 48;
/** How many complete exports stay in the bucket. */
export const KEEP_EXPORTS = 7;

/** The 27 public tables the migrations leave (28 created, trusted_devices dropped in 0034). */
export const EXPECTED_TABLES = [
  "admin_profiles", "agent_instructions", "agent_questions", "agent_runs", "api_idempotency", "api_keys",
  "attorney_profiles", "audit_log", "blog_posts", "case_results", "cities", "content_topics", "counties",
  "error_counts", "firm_settings", "lead_messages", "lead_notes", "lead_saved_views", "leads", "legal_pages",
  "location_pages", "message_templates", "practice_areas", "rate_limits", "redirects", "tasks", "testimonials",
]; // prettier-ignore

/** An error whose message is safe to print: it never carries a host, key, row value or file name. */
export class ExportError extends Error {}

const sha = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
const shaBuf = (buf) => createHash("sha256").update(buf).digest("hex");
const stampOf = (d) =>
  d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z"); // 20261128T215900Z
const STAMP = /^\d{8}T\d{6}Z$/;

/** The time a stamp names (20261128T215900Z), in ms, or null when it is not a stamp. */
export function stampMs(stamp) {
  if (typeof stamp !== "string" || !STAMP.test(stamp)) return null;
  const ms = Date.parse(
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`,
  );
  return Number.isNaN(ms) ? null : ms;
}

/** Which stamps to keep (the `keep` newest) and which to drop, from any list of stamps. */
export function splitKept(stamps, keep = KEEP_EXPORTS) {
  const sorted = [...new Set(stamps.filter((s) => stampMs(s) !== null))].sort();
  const cut = Math.max(sorted.length - keep, 0);
  return { drop: sorted.slice(0, cut), kept: sorted.slice(cut) };
}

/** A manifest object name that is safe to put in a delete: relative, no "." or ".." segment. */
function safeObjectName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    !name.startsWith("/") &&
    name.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..")
  );
}

/**
 * Did a failed `wrangler r2 object get` say that the object is not there? Anything else (a network error, a
 * timeout, a refused token) is a read error, and the caller must not treat the object as absent.
 */
export function objectMissing(result) {
  const text = `${result?.stderr ?? ""}\n${result?.stdout ?? ""}`;
  return /does not exist|not found|no such key|nosuchkey|\b404\b/i.test(text);
}

/**
 * Keep the KEEP_EXPORTS newest complete exports (MMG-12). Called only after the new export, its manifest and
 * the pointer were read back. exports/index.json lists the complete exports; the first time it is built from
 * the export the pointer named before this run. An old export is deleted object by object from the names in
 * its own manifest, then its manifest; it leaves the index only when every delete worked, so a failed delete
 * is tried again next run. Never throws: a prune that fails must not fail a good export.
 *
 * A read that fails is not the same as "not there". Only wrangler's own "does not exist" answer counts as
 * absent. If the index cannot be read for any other reason, nothing is pruned and the index is not written,
 * so the list of older exports is never replaced by a shorter one. If an old export's manifest cannot be
 * read, that export stays in the index and the next run tries again.
 */
export function pruneExports({ wrangler, dir, log, stamp, previous }) {
  try {
    const pipe = (key) =>
      wrangler(["r2", "object", "get", `${BUCKET}/${key}`, "--remote", "--pipe"]); // prettier-ignore
    const del = (key) =>
      wrangler(["r2", "object", "delete", `${BUCKET}/${key}`, "--remote"]);

    let known = previous ? [previous] : [];
    const idx = pipe("exports/index.json");
    if (idx.status === 0) {
      let listed;
      try {
        listed = JSON.parse(idx.stdout).stamps;
      } catch {
        listed = null;
      }
      if (!Array.isArray(listed)) {
        log("prune: the index of exports could not be read, nothing pruned and the index left as it is");
        return;
      }
      known = [...known, ...listed];
    } else if (!objectMissing(idx)) {
      log("prune: the index of exports could not be read, nothing pruned and the index left as it is");
      return;
    }
    const { drop, kept } = splitKept([...known, stamp]);
    const still = [];
    let pruned = 0;
    for (const old of drop) {
      if (old === stamp) continue; // never the export this run just made
      const man = pipe(`exports/${old}/manifest.json`);
      if (man.status !== 0 && objectMissing(man)) {
        // No manifest: it was pruned before, or it never was a complete export. Nothing to name, so nothing is deleted.
        continue;
      }
      let names = null;
      if (man.status === 0) {
        try {
          const objects = JSON.parse(man.stdout).objects;
          if (Array.isArray(objects)) names = objects.map((o) => o?.name);
        } catch {
          names = null;
        }
      }
      if (!names) {
        // The read failed or the manifest is not readable: keep the stamp so a later run tries again.
        log(`prune: the manifest of exports/${old}/ could not be read, the next run tries again`);
        still.push(old);
        continue;
      }
      if (!names.every(safeObjectName)) {
        log(`prune: exports/${old}/ left in place, its manifest names an unexpected object`);
        still.push(old);
        continue;
      }
      let failed = 0;
      for (const name of names) {
        if (del(`exports/${old}/${name}`).status !== 0) failed++;
      }
      // The manifest goes last: while it is there, a later run can still name the objects.
      if (failed === 0 && del(`exports/${old}/manifest.json`).status === 0) {
        pruned++;
        log(`prune: deleted exports/${old}/ (${names.length} objects)`);
      } else {
        log(`prune: exports/${old}/ not fully deleted, the next run tries again`);
        still.push(old);
      }
    }
    const indexFile = join(dir, "index.json");
    writeFileSync(
      indexFile,
      JSON.stringify({ stamps: [...still, ...kept].sort() }),
    );
    const put = wrangler(["r2", "object", "put", `${BUCKET}/exports/index.json`, "--file", indexFile, "--content-type", "application/json", "--remote"]); // prettier-ignore
    if (put.status !== 0) log("prune: the index of exports was not written");
    log(
      `exports kept: ${kept.length} (the ${KEEP_EXPORTS} newest are kept), deleted this run: ${pruned}`,
    );
  } catch {
    log("prune: stopped early, the next run tries again");
  }
}

// ---- the allow list -------------------------------------------------------------------------------------------

/**
 * The only requests this script may send. Anything else throws before a byte leaves the machine.
 * GET /rest/v1/*, GET /auth/v1/admin/users, GET /storage/v1/bucket, POST /storage/v1/object/list/*,
 * GET /storage/v1/object/authenticated/*.
 */
export function allowedRequest(method, path) {
  const p = path.split("?")[0];
  if (p.split("/").some((seg) => seg === ".." || seg === ".")) return false;
  if (method === "GET") {
    return (
      /^\/rest\/v1\/[A-Za-z0-9_]*$/.test(p) ||
      p === "/auth/v1/admin/users" ||
      p === "/storage/v1/bucket" ||
      /^\/storage\/v1\/object\/authenticated\/[^/]+\/.+/.test(p)
    );
  }
  if (method === "POST") return /^\/storage\/v1\/object\/list\/[^/]+$/.test(p);
  return false;
}

/**
 * A client for one Supabase project. fetchImpl and sleep are passed in so a test can fake them.
 * Returns { status, headers, body } where body is a Buffer. Retries a network error, a timeout, a 429 and a 5xx.
 */
export function makeClient({ baseUrl, key, fetchImpl, sleep }) {
  const base = baseUrl.replace(/\/+$/, "");
  return async function request(
    method,
    path,
    { body, headers = {}, timeoutMs = 20_000, tries = 3 } = {},
  ) {
    if (!allowedRequest(method, path))
      throw new ExportError(
        `refused: ${method} request outside the read-only allow list`,
      );
    let last = "no answer";
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        const res = await fetchImpl(`${base}${path}`, {
          method,
          headers: {
            apikey: key,
            authorization: `Bearer ${key}`,
            ...headers,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const buf = Buffer.from(await res.arrayBuffer());
        if (res.status === 429 || res.status >= 500)
          last = `status ${res.status}`;
        else if (!res.ok)
          throw new ExportError(`request failed (status ${res.status})`);
        else
          return {
            status: res.status,
            headers: { "content-range": res.headers.get("content-range") },
            body: buf,
          };
      } catch (err) {
        if (err instanceof ExportError) throw err;
        last = err?.name === "TimeoutError" ? "timeout" : "network error";
      }
      if (attempt < tries) await sleep(attempt * 2000);
    }
    throw new ExportError(`request failed (${last}, ${tries} tries)`);
  };
}

const json = (res) => JSON.parse(res.body.toString("utf8"));
const enc = (s) => encodeURIComponent(s);

// ---- the bucket guard -----------------------------------------------------------------------------------------

/** Is the bucket missing or public? Reads the two wrangler answers; fails closed. Returns null or the refusal. */
export function bucketRefusal({ devUrl, domains }) {
  const dev = `${devUrl.stdout}\n${devUrl.stderr}`;
  if (devUrl.status !== 0) {
    if (/10006|does not exist|not found|NoSuchBucket/i.test(dev))
      return `refused: bucket ${BUCKET} not found`;
    return `refused: could not read whether ${BUCKET} is public`;
  }
  if (domains.status !== 0)
    return `refused: could not read whether ${BUCKET} is public`;
  const dom = `${domains.stdout}\n${domains.stderr}`;
  if (
    /https?:\/\/\S*r2\.dev/i.test(dev) ||
    (/\benabled\b/i.test(dev) && !/\bdisabled\b/i.test(dev))
  )
    return `refused: ${BUCKET} is public (r2.dev address on)`;
  if (!/\bdisabled\b/i.test(dev))
    return `refused: could not read whether ${BUCKET} is public`;
  // Anything left after the CLI's own banner lines, other than a plain "none", is read as a connected domain.
  const left = dom
    .split("\n")
    .filter(
      (l) =>
        l.trim() && !/warning|wrangler|proxy|^[\s─-╿▲]*$|listing|⛅/i.test(l),
    )
    .join(" ")
    .trim();
  if (
    left &&
    !/\bno (custom )?domains?\b|^none$|^\[\s*\]$|\b0 (custom )?domains?\b/i.test(
      left,
    )
  )
    return `refused: ${BUCKET} is public (custom domain)`;
  return null;
}

// ---- reading Supabase -----------------------------------------------------------------------------------------

/** "0-499/1234" or "*\/0" gives the exact count; anything else is an error. */
export function countOf(contentRange) {
  const m = /\/(\d+)$/.exec(contentRange ?? "");
  if (!m)
    throw new ExportError("request failed (no exact count in the answer)");
  return Number(m[1]);
}

/** Tables and their primary keys, from the PostgREST OpenAPI list. Returns null when it cannot be read. */
export async function readTableList(request) {
  let spec;
  try {
    spec = json(
      await request("GET", "/rest/v1/", {
        headers: { accept: "application/openapi+json" },
      }),
    );
  } catch {
    return null;
  }
  if (!spec || typeof spec.paths !== "object") return null;
  const defs = spec.definitions ?? spec.components?.schemas ?? {};
  const out = new Map();
  for (const p of Object.keys(spec.paths)) {
    if (p === "/" || p.startsWith("/rpc/")) continue;
    const name = p.slice(1);
    const props = defs[name]?.properties ?? {};
    const pk = Object.keys(props).filter((c) =>
      /<pk\/>/.test(props[c]?.description ?? ""),
    );
    const order = pk.length
      ? pk
      : "id" in props
        ? ["id"]
        : Object.keys(props).slice(0, 1);
    out.set(name, { order });
  }
  return out;
}

const orderParam = (cols) =>
  cols.length ? `&order=${cols.map((c) => `${enc(c)}.asc`).join(",")}` : "";

/** One table: all rows in pages, equal to the exact count read on the first page. One more try if a row arrived mid-read. */
export async function readTable(request, name, order) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const rows = [];
    let count = null;
    for (let offset = 0; ; offset += PAGE) {
      const res = await request(
        "GET",
        `/rest/v1/${name}?select=*&limit=${PAGE}&offset=${offset}${orderParam(order)}`,
        { headers: { prefer: "count=exact" } },
      );
      const page = json(res);
      if (count === null) count = countOf(res.headers["content-range"]);
      rows.push(...page);
      if (page.length < PAGE || rows.length >= count) break;
    }
    if (rows.length === count) return { rows, count };
    if (attempt === 2)
      throw new ExportError(
        `count mismatch on ${name}: counted ${count}, read ${rows.length}`,
      );
  }
  throw new ExportError(`count mismatch on ${name}`); // unreachable
}

/** The exact count of a table without its rows (preflight). */
export async function countTable(request, name) {
  const res = await request("GET", `/rest/v1/${name}?select=*&limit=1`, {
    headers: { prefer: "count=exact" },
  });
  return countOf(res.headers["content-range"]);
}

/** All Auth users, paged. The answer carries no password hashes. */
export async function readAuthUsers(request) {
  const users = [];
  for (let page = 1; page <= 500; page++) {
    const res = json(
      await request(
        "GET",
        `/auth/v1/admin/users?page=${page}&per_page=${AUTH_PAGE}`,
      ),
    );
    const batch = Array.isArray(res) ? res : (res.users ?? []);
    users.push(...batch);
    if (batch.length < AUTH_PAGE) return users;
  }
  throw new ExportError(
    "refused: more than 100000 Auth users, the page limit was reached",
  );
}

/** Every object of one bucket, folders recursed. Returns [{ name, bytes }]. */
export async function listBucket(request, bucket) {
  const objects = [];
  const walk = async (prefix) => {
    for (let offset = 0; ; offset += 1000) {
      const res = json(
        await request("POST", `/storage/v1/object/list/${enc(bucket)}`, {
          body: {
            prefix,
            limit: 1000,
            offset,
            sortBy: { column: "name", order: "asc" },
          },
        }),
      );
      for (const it of res) {
        const full = prefix ? `${prefix}/${it.name}` : it.name;
        if (it.id === null || it.id === undefined)
          await walk(full); // a folder
        else
          objects.push({ name: full, bytes: Number(it.metadata?.size ?? 0) });
      }
      if (res.length < 1000) return;
    }
  };
  await walk("");
  return objects;
}

/** A name that cannot climb out of the folder it is written to. */
export const safeSegment = (s) =>
  s === ""
    ? "%00"
    : s === "."
      ? "%2E"
      : s === ".."
        ? "%2E%2E"
        : s.replace(
            /[\0\\]/g,
            (c) =>
              `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
          );

/** Split a list of [{ file, bytes }] into parts of at most PART_BYTES. A single object above it is refused. */
export function splitParts(files, limit = PART_BYTES) {
  const parts = [];
  let cur = [];
  let size = 0;
  for (const f of files) {
    if (f.bytes > limit)
      throw new ExportError(
        "refused: one Storage object is above 250 MiB and cannot go in one part",
      );
    if (cur.length && size + f.bytes > limit) {
      parts.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(f);
    size += f.bytes;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

// ---- the run --------------------------------------------------------------------------------------------------

/**
 * The whole run, with every outside call passed in so a test can fake them.
 * deps: request (the read-only client) wrangler(args) tar({ out, base, files }) dir now() sleep() log()
 * Returns { outcome: "complete" | "already complete" | "database not answering" | "preflight", prefix? }
 * Throws ExportError (the run fails) when it cannot export and the newest complete export is over STALE_HOURS old.
 */
export async function run({ mode, event, force, deps }) {
  const { request, wrangler, tar, dir, log, sleep } = deps;
  if (mode !== "preflight" && mode !== "export")
    throw new ExportError(`refused: unknown mode ${JSON.stringify(mode)}`);

  // (a) the guard, before Supabase is touched
  const refusal = bucketRefusal({
    devUrl: wrangler(["r2", "bucket", "dev-url", "get", BUCKET]),
    domains: wrangler(["r2", "bucket", "domain", "list", BUCKET]),
  });
  if (refusal) throw new ExportError(refusal);
  log(`bucket ${BUCKET}: exists, not public`);

  // (b) the newest complete export, from the pointer, and how old it is (MMG-12)
  let newest = null; // { stamp, hours }
  if (mode === "export") {
    const ptr = wrangler([
      "r2",
      "object",
      "get",
      `${BUCKET}/exports/latest-complete.json`,
      "--remote",
      "--pipe",
    ]);
    if (ptr.status === 0) {
      try {
        const stamp = JSON.parse(ptr.stdout).stamp;
        const ms = stampMs(stamp);
        if (ms !== null)
          newest = {
            stamp,
            hours: Math.floor((deps.now().getTime() - ms) / HOUR_MS),
          };
      } catch {
        /* an unreadable pointer is not a complete export: go on */
      }
    }
  }
  // Idle check: a scheduled export stops at once only while the newest complete export is fresh.
  if (
    newest &&
    event === "schedule" &&
    force !== "yes" &&
    newest.hours < FRESH_HOURS
  ) {
    log(
      `already complete: exports/${newest.stamp}/ is ${Math.max(newest.hours, 0)} hours old, the next export is due at ${FRESH_HOURS}`,
    );
    return { outcome: "already complete", prefix: `exports/${newest.stamp}` };
  }
  if (newest)
    log(
      `newest complete export: exports/${newest.stamp}/, ${newest.hours} hours old`,
    );

  // (c) probe the database twice, 30 seconds apart
  let answers = false;
  for (let i = 0; i < 2 && !answers; i++) {
    if (i > 0) await sleep(30_000);
    try {
      await request("GET", "/rest/v1/practice_areas?select=id&limit=1", {
        timeoutMs: 10_000,
        tries: 1,
      });
      answers = true;
    } catch {
      /* try once more */
    }
  }
  if (!answers) {
    // MMG-12: quiet only while a recent copy exists. A stale backup must be seen.
    if (newest && newest.hours > STALE_HOURS)
      throw new ExportError(
        `database not answering and the newest complete export is ${newest.hours} hours old (limit ${STALE_HOURS}): the backup is stale`,
      );
    log("database not answering, no export this run");
    return { outcome: "database not answering" };
  }
  log("database answers");

  // (d) tables
  const listed = await readTableList(request);
  const names = listed ? [...listed.keys()].sort() : [...EXPECTED_TABLES];
  const missing = EXPECTED_TABLES.filter((t) => !names.includes(t));
  const extra = names.filter((t) => !EXPECTED_TABLES.includes(t));
  log(
    `tables ${names.length} listed, ${EXPECTED_TABLES.length} expected from migrations${listed ? "" : " (list not readable, using the expected names)"}`,
  );
  if (missing.length)
    log(`tables expected but not listed: ${missing.join(", ")}`);
  if (extra.length) log(`tables listed but not expected: ${extra.join(", ")}`);

  const tables = [];
  if (mode === "preflight") {
    for (const name of names) {
      const count = await countTable(request, name);
      log(`table ${name}: ${count} rows`);
      tables.push({ name, count, exported: 0 });
    }
  } else {
    mkdirSync(join(dir, "tables"), { recursive: true });
    for (const name of names) {
      const { rows, count } = await readTable(
        request,
        name,
        listed?.get(name)?.order ?? [],
      );
      const file = `tables/${name}.json`;
      writeFileSync(join(dir, file), JSON.stringify(rows));
      log(`table ${name}: ${count} rows, ${rows.length} read`);
      tables.push({ name, count, exported: rows.length, file });
    }
  }
  const rowTotal = tables.reduce((n, t) => n + t.count, 0);

  // (e) auth users
  const users = await readAuthUsers(request);
  log(`auth users: ${users.length} (password hashes not in the export)`);
  if (mode === "export")
    writeFileSync(
      join(dir, "auth-users.json"),
      JSON.stringify({ hashes: false, users }),
    );

  // (f) storage
  const bucketList = json(await request("GET", "/storage/v1/bucket"));
  const storage = [];
  for (const b of bucketList.map((x) => x.id ?? x.name).sort()) {
    const objects = await listBucket(request, b);
    const bytes = objects.reduce((n, o) => n + o.bytes, 0);
    log(`storage bucket ${b}: ${objects.length} objects, ${bytes} bytes`);
    storage.push({ bucket: b, objects, bytes, parts: [], index: null });
  }
  const fileTotal = storage.reduce((n, s) => n + s.objects.length, 0);

  if (mode === "preflight") {
    log("preflight: nothing uploaded");
    return {
      outcome: "preflight",
      tables,
      rowTotal,
      users: users.length,
      files: fileTotal,
    };
  }

  const uploads = []; // { name, file }: names are relative to exports/[stamp]/
  for (const t of tables)
    uploads.push({ name: t.file, file: join(dir, t.file) });
  uploads.push({ name: "auth-users.json", file: join(dir, "auth-users.json") });

  for (const s of storage) {
    if (!s.objects.length) continue;
    const base = join(dir, "storage", s.bucket);
    const entries = [];
    for (const o of s.objects) {
      const rel = o.name.split("/").map(safeSegment).join("/");
      const res = await request(
        "GET",
        `/storage/v1/object/authenticated/${enc(s.bucket)}/${o.name.split("/").map(enc).join("/")}`,
        { timeoutMs: 120_000 },
      );
      const dest = join(base, "objects", rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, res.body);
      entries.push({
        name: o.name,
        file: join("objects", rel),
        bytes: res.body.length,
        sha256: shaBuf(res.body),
      });
    }
    const indexName = `storage-${s.bucket}-index.json`;
    writeFileSync(join(dir, indexName), JSON.stringify(entries));
    uploads.push({ name: indexName, file: join(dir, indexName) });
    s.index = indexName;
    const parts = splitParts(
      entries.map((e) => ({ file: e.file, bytes: e.bytes })),
    );
    parts.forEach((files, i) => {
      const name = `storage-${s.bucket}-part-${String(i + 1).padStart(3, "0")}.tar.gz`;
      const out = join(dir, name);
      const r = tar({ out, base, files: files.map((f) => f.file) });
      if (r.status !== 0)
        throw new ExportError(`export failed (tar exit ${r.status})`);
      if (statSync(out).size > MAX_BYTES)
        throw new ExportError(
          "refused: a tar part is above 300 MiB, wrangler cannot upload it in one object",
        );
      uploads.push({ name, file: out });
      s.parts.push(name);
    });
    s.bytes = entries.reduce((n, e) => n + e.bytes, 0);
    // free the unpacked files, the tar parts hold them
    rmSync(base, { recursive: true, force: true });
  }

  // (g) upload every file and read it back
  const stamp = stampOf(deps.now());
  const prefix = `exports/${stamp}`;
  const put = (key, file, type) =>
    wrangler([
      "r2",
      "object",
      "put",
      `${BUCKET}/${key}`,
      "--file",
      file,
      "--content-type",
      type,
      "--remote",
    ]);
  const get = (key, file) =>
    wrangler([
      "r2",
      "object",
      "get",
      `${BUCKET}/${key}`,
      "--file",
      file,
      "--remote",
    ]);
  const verified = (key, file, type) => {
    const p = put(key, file, type);
    if (p.status !== 0)
      throw new ExportError(
        `upload of ${key.split("/").pop()} failed (exit ${p.status})`,
      );
    const back = `${file}.readback`;
    const g = get(key, back);
    const equal =
      g.status === 0 &&
      existsSync(back) &&
      statSync(back).size === statSync(file).size &&
      sha(back) === sha(file);
    rmSync(back, { force: true });
    return equal;
  };
  const objects = [];
  let bad = 0;
  for (const u of uploads) {
    const type = u.name.endsWith(".json")
      ? "application/json"
      : "application/gzip";
    const equal = verified(`${prefix}/${u.name}`, u.file, type);
    if (!equal) bad++;
    objects.push({
      name: u.name,
      bytes: statSync(u.file).size,
      sha256: sha(u.file),
    });
    if (!equal) log(`read back ${u.name}: equal no`);
  }
  log(`read back: ${objects.length - bad} of ${objects.length} files equal`);
  if (bad > 0) throw new ExportError(`the read-back failed for ${bad} file(s)`);

  // (h) the manifest, then the pointer. Only now is the export complete.
  const manifest = {
    stamp,
    exportedAt: deps.now().toISOString(),
    tables: {
      listed: names.length,
      expected: EXPECTED_TABLES.length,
      missingExpected: missing,
      notExpected: extra,
      items: tables.map((t) => ({
        name: t.name,
        rows: t.count,
        exported: t.exported,
        file: t.file,
      })),
    },
    rows: rowTotal,
    auth: {
      users: users.length,
      hashes: false,
      file: "auth-users.json",
      note: "The Admin API never returns password hashes. A user without one gets a new invite after the move.",
    },
    storage: storage.map((s) => ({
      bucket: s.bucket,
      files: s.objects.length,
      bytes: s.bytes,
      index: s.index,
      parts: s.parts,
    })),
    objects,
  };
  const manifestFile = join(dir, "manifest.json");
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  if (!verified(`${prefix}/manifest.json`, manifestFile, "application/json"))
    throw new ExportError("the read-back failed for manifest.json");
  const pointerFile = join(dir, "latest-complete.json");
  writeFileSync(
    pointerFile,
    JSON.stringify({ stamp, manifest: `${prefix}/manifest.json` }),
  );
  if (
    !verified("exports/latest-complete.json", pointerFile, "application/json")
  )
    throw new ExportError("the read-back failed for latest-complete.json");

  // (i) keep the newest KEEP_EXPORTS complete exports; only now, with the new one complete and read back
  pruneExports({ wrangler, dir, log, stamp, previous: newest?.stamp });

  log(
    `export complete: ${prefix}/ tables ${tables.length} of ${names.length}, rows ${rowTotal}, auth users ${users.length} (hashes no), files ${fileTotal} (${storage.map((s) => `${s.bucket} ${s.objects.length}`).join(", ") || "none"}), read back ok`,
  );
  return { outcome: "complete", prefix, stamp, manifest };
}

// ---- the real calls -------------------------------------------------------------------------------------------

function realDeps(dir, env) {
  const wrangler = (args) =>
    spawnSync("pnpm", ["exec", "wrangler", ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: process.env,
    });
  return {
    request: makeClient({
      baseUrl: env.NEXT_PUBLIC_SUPABASE_URL,
      key: env.SUPABASE_SERVICE_ROLE_KEY,
      fetchImpl: fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    }),
    wrangler,
    // The list of files goes in on stdin, so a long list never meets the argument limit.
    tar: ({ out, base, files }) =>
      spawnSync("tar", ["-czf", out, "-C", base, "-T", "-"], {
        input: files.join("\n"),
        encoding: "utf8",
      }),
    dir,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (l) => console.log(l),
  };
}

async function main() {
  const mode = process.env.MODE || "preflight";
  for (const v of [
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID",
  ]) {
    if (!process.env[v]) throw new ExportError(`refused: ${v} is not set`);
  }
  if (!/^https:\/\//.test(process.env.NEXT_PUBLIC_SUPABASE_URL))
    throw new ExportError(
      "refused: NEXT_PUBLIC_SUPABASE_URL is not an https address",
    );
  const dir = mkdtempSync(join(tmpdir(), "supabase-export-"));
  try {
    await run({
      mode,
      event: process.env.EVENT,
      force: process.env.FORCE,
      deps: realDeps(dir, process.env),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    // Our own messages only; any other error can quote a host, a key or a row.
    const msg =
      err instanceof ExportError
        ? err.message
        : `failed (${typeof err?.code === "string" ? err.code : "no code"})`;
    console.error(`supabase-export ${msg}`);
    process.exit(1);
  });
}
