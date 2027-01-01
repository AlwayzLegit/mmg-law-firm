// Copy the Supabase safety export into MMG Law's STAGING D1 database and STAGING media bucket
// (OPS-466, part 4B of OPS-366, part of OPS-353, the move off Supabase).
//
//   DRY_RUN=true  node scripts/staging-copy/copy.mjs   read the export, check it, print the plan, write NOTHING (default)
//   DRY_RUN=false node scripts/staging-copy/copy.mjs   load every table, the Auth users and the media files, then verify
//
// Started by hand from .github/workflows/staging-copy.yml, from main only. It reads the complete export that
// scripts/supabase-export/export.mjs (OPS-430) left in the private R2 bucket, so it never touches Supabase.
//
// Targets (COPY_TARGET), each a fixed database and bucket in TARGETS below; any other value is refused:
//   staging        mmg-law-staging and mmg-law-media-staging, people's details masked (MMG-M5)
//   production     mmg-law-production and mmg-law-media, nothing masked (OPS-367, the live cutover). The workflow runs
//                  a production write only behind the cloudflare-production environment, so the owner approves it.
//                  On a write run an empty database first gets migrations/d1 (every statement IF NOT EXISTS).
//   local-fixture  wrangler's local D1 and local R2 on the runner, used by CI with a made-up export (no secret)
//
// Modes (COPY_MODE):
//   full   (default) every row is an upsert on its primary key and the keys must match the export exactly. On
//          production a full run is refused once the database holds a key the export lacks: the live site has
//          written to it, and a full run would put older values over the site's own.
//   delta  for the catch-up after the switch (OPS-367): a row is inserted only when its key is not there yet
//          (ON CONFLICT DO NOTHING), so nothing the site wrote is changed. Verify checks that every key of the export
//          is in D1 and prints how many D1 keys the export lacks (the site's own rows).
//
// The log is public (the repo is public): table names, counts, yes or no and the first 12 characters of a
// checksum. Never a row value, email, key, file name or host.
//
// Reading from R2 (OPS-541): every download has a time limit (8 minutes for a .tar.gz archive, 2 minutes for
// anything else) and up to 4 tries, with waits of 15, 30 and 60 seconds between them. Each failed try prints
// one line, "download try N of 4: exit CODE, TAIL", where CODE is wrangler's exit code or "timeout" and TAIL is
// the last 200 characters of its stderr with keys, names, ids, emails and URLs replaced by [x]. Only a real
// not-found answer is called "missing from the export"; four failed tries are "failed after 4 tries".
//
// Loading into D1 (OPS-550): the statements go in SQL files of at most 800,000 bytes, each file one wrangler call.
// A file that loads prints "loaded file N of M (tables: a, b)". A file that fails stops the run with
// "the load failed (file N of M, tables: a, b): CAUSE". CAUSE is built by d1Cause from an allow-list of known
// message shapes (UNIQUE, NOT NULL, CHECK, FOREIGN KEY, size, timeout and a few more), with identifiers kept only
// when they are plain names. Wrangler's own text is never printed, because SQLite can quote part of a statement
// and the log is public. A message not on the list prints "unrecognized error (exit CODE, N characters)". The load
// is an upsert on the primary key, so a rerun after a failed file loads the same rows as one clean run.
//
// What OPS-554 added: (1) a generated column (blog_posts.word_count) is never written, D1 computes it; the list is
// read from migrations/d1 at run time. (2) The keys are read back in groups of at most 5 tables, because D1 refuses a
// compound SELECT with more than 5 terms; the dry run reads them back too (a SELECT, nothing written). (3) When a load
// file fails on staging, wrangler's raw text (token replaced) is kept in the private export bucket under
// diagnostics/[run stamp]/load-file-N.txt and the log prints only that key and the length. Claude in chat reads the
// object through the Cloudflare connector. The public log still never holds a row value, email or quoted text.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { D1_SCHEMA } from "../../src/lib/db/d1Schema.generated.ts";
import { authRowsFromSupabase } from "../../src/lib/auth/import-users.ts";

export const STAGING_DB = "mmg-law-staging";
export const STAGING_BUCKET = "mmg-law-media-staging";
export const PRODUCTION_DB = "mmg-law-production";
export const PRODUCTION_BUCKET = "mmg-law-media";

/** Each target's database and bucket, fixed here so nothing outside this file can point the copy elsewhere. */
export const TARGETS = {
  staging: { label: "staging", db: STAGING_DB, bucket: STAGING_BUCKET, mask: true, strict: true, applySchema: false },
  production: { label: "production", db: PRODUCTION_DB, bucket: PRODUCTION_BUCKET, mask: false, strict: true, applySchema: true },
  // The fixture stands in for staging, so its lines read the same.
  "local-fixture": { label: "staging", db: "DB", bucket: STAGING_BUCKET, mask: true, strict: false, applySchema: false },
};
export const MODES = ["full", "delta"];
export const EXPORT_BUCKET = "mmg-law-supabase-export";
/** D1 refuses a statement above 100 KB. One row is one statement, so a bigger row is refused with its table name. */
export const MAX_STATEMENT_BYTES = 100_000;
/** One SQL file for `wrangler d1 execute --file` holds statements up to about this many bytes. */
export const FILE_BYTES = 800_000;
export const MEDIA_BUCKET = "media";
const AUTH_TABLE = "auth_users";
const SEP = "\u001f";

/** The 27 public tables the export must hold (same list as scripts/supabase-export/export.mjs). */
export const EXPECTED_TABLES = [
  "admin_profiles", "agent_instructions", "agent_questions", "agent_runs", "api_idempotency", "api_keys",
  "attorney_profiles", "audit_log", "blog_posts", "case_results", "cities", "content_topics", "counties",
  "error_counts", "firm_settings", "lead_messages", "lead_notes", "lead_saved_views", "leads", "legal_pages",
  "location_pages", "message_templates", "practice_areas", "rate_limits", "redirects", "tasks", "testimonials",
]; // prettier-ignore

/** D1 refuses a compound SELECT above this many terms (measured on mmg-law-staging, OPS-554: 5 ok, 6 refused). */
export const D1_MAX_COMPOUND = 5;

const MIGRATIONS_DIR = new URL("../../migrations/d1/", import.meta.url);

/**
 * The generated columns of each table, read from the CREATE TABLE blocks of migrations/d1 (OPS-554): a column line
 * with GENERATED ALWAYS AS. SQLite refuses to write such a column ("cannot INSERT into generated column"), and the
 * Postgres export carries them (blog_posts.word_count), so the copy leaves them to D1.
 */
export function generatedColumnsOf(sql) {
  const out = {};
  let table = null;
  for (const line of String(sql).split("\n")) {
    if (/^\s*--/.test(line)) continue;
    const t = /^\s*CREATE TABLE (?:IF NOT EXISTS )?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\(/i.exec(line);
    if (t) table = t[1];
    else if (/^\s*\)\s*;/.test(line)) table = null;
    const c = table && /^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s+[A-Za-z]+\b.*\bGENERATED\s+ALWAYS\s+AS\b/i.exec(line);
    if (c) (out[table] ??= []).push(c[1]);
  }
  return out;
}

/** The D1 schema files in order, applied to an empty production database on a write run (OPS-367). */
export const SCHEMA_FILES = readdirSync(MIGRATIONS_DIR)
  .filter((n) => /^\d{4}_[a-z0-9_]+\.sql$/.test(n))
  .sort()
  .map((n) => fileURLToPath(new URL(n, MIGRATIONS_DIR)));

export const GENERATED_COLUMNS = (() => {
  const all = {};
  for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith(".sql")).sort())
    for (const [t, cols] of Object.entries(generatedColumnsOf(readFileSync(new URL(f, MIGRATIONS_DIR), "utf8"))))
      (all[t] ??= []).push(...cols);
  return all;
})();

/** An error whose message is safe to print: it never carries a host, key, row value or file name. */
export class CopyError extends Error {}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const shaFile = (path) => sha256(readFileSync(path));
const short = (hex) => hex.slice(0, 12);

// ---- values ---------------------------------------------------------------------------------------------------

/** A string that is already JSON text stays as it is, anything else becomes a JSON string (as src/lib/db/d1Sql.ts). */
function jsonTextOrString(s) {
  try {
    JSON.parse(s);
    return s;
  } catch {
    return JSON.stringify(s);
  }
}

/** A Postgres JSON value turned into the value D1 stores, by column kind. Mirrors encodeValue in src/lib/db/d1Sql.ts. */
export function encodeValue(kind, value) {
  if (value === undefined || value === null) return null;
  if (kind === "bool") {
    if (value === true || value === "true" || value === "t" || value === 1 || value === "1") return 1;
    if (value === false || value === "false" || value === "f" || value === 0 || value === "0") return 0;
    return value ? 1 : 0;
  }
  if (kind === "json") return typeof value === "string" ? jsonTextOrString(value) : JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (Array.isArray(value) || typeof value === "object") return JSON.stringify(value);
  return value;
} // prettier-ignore

/** One SQL literal. Strings are single-quoted with the quote doubled; a number must be finite. */
export function sqlLiteral(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new CopyError("refused: a number in the export is not finite");
    return String(v);
  }
  if (typeof v === "bigint") return v.toString();
  const s = String(v);
  if (s.includes("\0")) throw new CopyError("refused: a text value in the export holds a NUL character");
  return `'${s.replace(/'/g, "''")}'`;
}

const quoteId = (name) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new CopyError("refused: a table or column name is not plain");
  return `"${name}"`;
};

/**
 * One upsert statement for a row. ON CONFLICT on the primary key, never INSERT OR REPLACE: a replace deletes the old
 * row first and cascades the delete to the child rows. A second run therefore changes nothing but the same values.
 * Columns the export does not have are left to their defaults; a column the schema does not know is refused.
 */
export function upsertStatement(
  table,
  row,
  info = D1_SCHEMA[table],
  generated = GENERATED_COLUMNS[table] ?? [],
  { insertOnly = false } = {},
) {
  if (!info) throw new CopyError(`refused: ${table} is not in the D1 schema`);
  const unknown = Object.keys(row).filter((c) => !(c in info.columns));
  const cols = Object.keys(row).filter((c) => !generated.includes(c)); // a generated column stays known but is never written
  if (unknown.length) throw new CopyError(`refused: ${table} has ${unknown.length} column(s) the D1 schema does not know`);
  const missingPk = info.pk.filter((c) => row[c] === null || row[c] === undefined);
  if (missingPk.length) throw new CopyError(`refused: a row of ${table} has no primary key`);
  const vals = cols.map((c) => sqlLiteral(encodeValue(info.columns[c], row[c])));
  const update = cols.filter((c) => !info.pk.includes(c));
  const conflict = info.pk.map(quoteId).join(", ");
  // insertOnly (COPY_MODE delta): a row already there is left as it is.
  const tail = update.length && !insertOnly
    ? `DO UPDATE SET ${update.map((c) => `${quoteId(c)} = excluded.${quoteId(c)}`).join(", ")}`
    : "DO NOTHING";
  const sql = `INSERT INTO ${quoteId(table)} (${cols.map(quoteId).join(", ")}) VALUES (${vals.join(", ")}) ON CONFLICT (${conflict}) ${tail};`;
  if (Buffer.byteLength(sql) > MAX_STATEMENT_BYTES)
    throw new CopyError(`refused: a row of ${table} is above D1's 100 KB statement limit`);
  return sql;
}

// ---- masking (audit MMG-M5) -------------------------------------------------------------------------------------

/**
 * Staging needs the shape of real data, not real people. Staging gets deploys of code before review, so the people
 * who wrote to the firm are masked on the way in: names, phones, emails, the incident text, the intake answers, the
 * consent IP and the user agent of every lead, the body of every note and message, and the IP and lead diffs of the
 * audit log. A masked value keeps its NULL or not NULL, its type and the CHECK rules, and is derived from the row's
 * primary key, so the same row gets the same masked value on every run. Ids, statuses, dates, practice areas and
 * every content table are copied as they are. Phones use the 555-01xx range kept for fiction, emails .invalid, IPs
 * 192.0.2.0/24 (TEST-NET-1).
 *
 * An API key of the live site must not open staging. Only its hash is stored, and the same hash accepts the same key,
 * so the row (kept, because agent runs point at it) gets a hash and a prefix that no key has, and arrives revoked.
 */
export const MASKED_TABLES = ["leads", "lead_notes", "lead_messages", "tasks", "audit_log", "api_keys"];
// A task title is free text an admin types and can name a client, so tasks count as lead data.
const LEAD_ENTITIES = new Set(["lead", "leads", "lead_notes", "lead_messages", "tasks"]);

const tag = (row, table) => sha256(`${table}:${String(row?.id ?? "")}`).slice(0, 8);
const keep = (v, masked) => (v === null || v === undefined ? v : masked);

export function maskRow(table, row) {
  if (!MASKED_TABLES.includes(table) || !row || typeof row !== "object") return row;
  const h = tag(row, table);
  const n = parseInt(h.slice(0, 4), 16);
  const out = { ...row };
  const set = (col, masked) => {
    if (col in out) out[col] = keep(out[col], masked);
  };
  if (table === "leads") {
    set("full_name", `Test Lead ${h.slice(0, 6)}`);
    set("email", `lead-${h}@example.invalid`);
    set("phone", `+1818555${String(100 + (n % 100)).padStart(4, "0")}`);
    set("description", "Masked for staging.");
    set("consent_ip", "192.0.2.1");
    set("user_agent", "masked");
    set("referrer", "https://example.invalid/");
    set("gclid", "masked");
    set("rejection_reason", "Masked for staging.");
    set("intake", {});
  } else if (table === "lead_notes") {
    set("body", "Masked note.");
  } else if (table === "lead_messages") {
    set("body", "Masked message.");
    set("subject", "Masked subject");
  } else if (table === "tasks") {
    set("title", "Masked task.");
  } else if (table === "audit_log") {
    set("ip", "192.0.2.1");
    if (LEAD_ENTITIES.has(String(out.entity))) set("diff", null);
  } else if (table === "api_keys") {
    // Not a SHA-256 hex text, so no key can hash to it. Written even where the export has no such column.
    out.key_hash = `masked-${h}`;
    out.prefix = `masked-${h}`;
    out.revoked_at = row.revoked_at ?? "2000-01-01T00:00:00.000Z";
  }
  return out;
}

/** Tables in the order their foreign keys need: a parent before its children. A self reference is ignored. */
export function loadOrder(names, schema = D1_SCHEMA) {
  const left = new Set(names);
  const out = [];
  while (left.size) {
    const ready = [...left].filter((t) =>
      (schema[t]?.fks ?? []).every((fk) => fk.table === t || !left.has(fk.table)),
    );
    // A cycle cannot be ordered: take the rest as they are, the database will say if a row needs another.
    const take = ready.length ? ready : [...left];
    for (const t of take.sort()) {
      out.push(t);
      left.delete(t);
    }
  }
  return out;
}

/**
 * Statements packed into SQL files of at most FILE_BYTES. Takes items { table, sql } and returns files
 * { sql, tables, statements, largest }, where tables lists the tables of the file in first-seen order, each once,
 * statements counts them and largest is { bytes, table } of the biggest statement (OPS-554).
 */
export function packStatements(items, limit = FILE_BYTES) {
  const files = [];
  let cur = [];
  let tables = [];
  let size = 0;
  const close = () => {
    let largest = { bytes: 0, table: "" };
    for (const i of cur) if (Buffer.byteLength(i.sql) > largest.bytes) largest = { bytes: Buffer.byteLength(i.sql), table: i.table };
    files.push({ sql: cur.map((i) => i.sql).join("\n"), tables, statements: cur.length, largest });
    cur = [];
    tables = [];
    size = 0;
  };
  for (const it of items) {
    const n = Buffer.byteLength(it.sql) + 1;
    if (cur.length && size + n > limit) close();
    cur.push(it);
    if (!tables.includes(it.table)) tables.push(it.table);
    size += n;
  }
  if (cur.length) close();
  return files;
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const NAME = "[A-Za-z_][A-Za-z0-9_.]*";
/** Known message shapes of D1 and SQLite, each with the fixed words to print. A captured name is printed only if plain. */
const D1_CAUSES = [
  [new RegExp(`UNIQUE constraint failed: (${NAME}(?:, ?${NAME})*)`), (m) => `UNIQUE constraint failed: ${m[1].split(/, ?/).filter((n) => PLAIN_NAME.test(n)).join(", ")}`],
  [new RegExp(`NOT NULL constraint failed: (${NAME})`), (m) => `NOT NULL constraint failed: ${m[1]}`],
  [new RegExp(`CHECK constraint failed:? (${NAME})(?![\\w.(])`), (m) => `CHECK constraint failed: ${m[1]}`],
  [/CHECK constraint failed/, () => "CHECK constraint failed"],
  [/FOREIGN KEY constraint failed/, () => "FOREIGN KEY constraint failed"],
  [/PRIMARY KEY must be unique/, () => "PRIMARY KEY must be unique"],
  [/too many SQL variables/, () => "too many SQL variables"],
  [/statement too long/i, () => "statement too long"],
  [/SQLITE_TOOBIG/, () => "SQLITE_TOOBIG"],
  [/SQLITE_BUSY/, () => "SQLITE_BUSY"],
  [/D1_RESET_DO/, () => "D1_RESET_DO"],
  [/timed out|timeout/i, () => "timed out"],
  [/Network connection lost/i, () => "Network connection lost"],
  [new RegExp(`no such table: (${NAME})`), (m) => `no such table: ${m[1]}`],
  [new RegExp(`no such column: (${NAME})`), (m) => `no such column: ${m[1]}`],
  [new RegExp(`table (${NAME}) has no column named (${NAME})`), (m) => `table ${m[1]} has no column named ${m[2]}`],
  [/datatype mismatch/, () => "datatype mismatch"],
  // OPS-554: shapes met or expected when the load fails. Fixed words and plain names only, never the quoted text around.
  [new RegExp(`cannot INSERT into generated column (?:"(${NAME})"|(${NAME})(?=[\\s:]|$))`), (m) => `cannot INSERT into generated column ${m[1] ?? m[2]}`],
  [/cannot INSERT into generated column/, () => "cannot INSERT into generated column"],
  [new RegExp(`cannot UPDATE generated column (?:"(${NAME})"|(${NAME})(?=[\\s:]|$))`), (m) => `cannot UPDATE generated column ${m[1] ?? m[2]}`],
  [/cannot UPDATE generated column/, () => "cannot UPDATE generated column"],
  [/too many terms in compound SELECT/, () => "too many terms in compound SELECT"],
  [/string or blob too big/, () => "string or blob too big"],
  [/syntax error/, () => "syntax error"],
  [/unrecognized token/, () => "unrecognized token"],
];

/**
 * The cause of a failed D1 file for a public log (OPS-550). Only the earliest known message shape in the text is
 * kept, as fixed words plus plain table and column names. Anything else, quoted values and emails included, is
 * never printed: the answer is "unrecognized error (exit CODE, N characters)".
 */
export function d1Cause(text, exit = "unknown") {
  const t = String(text ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim();
  let best = null;
  for (const [re, say] of D1_CAUSES) {
    const m = re.exec(t);
    if (m && (!best || m.index < best.index)) best = { index: m.index, text: say(m) };
  }
  return best ? best.text : `unrecognized error (exit ${exit}, ${t.length} characters)`;
}

/** The R2 key of a file: the "media" bucket's keys as they are, every other bucket's with its name as a prefix.
 *  The same rule as r2Key in src/lib/storage/provider.ts (OPS-465), so the site finds what this tool puts. */
export function r2KeyOf(bucket, name) {
  return bucket === MEDIA_BUCKET ? name : `${bucket}/${name}`;
}

const TYPES = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".avif": "image/avif",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".pdf": "application/pdf",
  ".mp4": "video/mp4", ".webm": "video/webm", ".json": "application/json", ".txt": "text/plain",
}; // prettier-ignore
export const contentTypeOf = (name) => TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";

/** The primary key of each row as one string, the way the SELECT in pkQuery builds it. */
export const pkStrings = (rows, pk) => rows.map((r) => pk.map((c) => String(r[c])).join(SEP));

/**
 * SELECTs that give every table's primary keys: columns t (table) and k (key). One statement holds at most
 * D1_MAX_COMPOUND tables, because D1 refuses a longer compound SELECT (OPS-554). Returns an array of statements.
 */
export function pkQuery(tables, max = D1_MAX_COMPOUND) {
  const one = (t) => {
    const pk = D1_SCHEMA[t].pk.map((c) => `CAST(${quoteId(c)} AS TEXT)`);
    return `SELECT '${t}' AS t, ${pk.join(` || char(31) || `)} AS k FROM ${quoteId(t)}`;
  };
  const out = [];
  for (let i = 0; i < tables.length; i += max) out.push(tables.slice(i, i + max).map(one).join(" UNION ALL "));
  return out;
}

/** Runs the pkQuery statements in order. Returns { ok, rows } or { ok: false, at, of } for the one that failed. */
async function readKeysBack(d1Query, tables) {
  const queries = pkQuery(tables);
  const rows = [];
  for (const [i, q] of queries.entries()) {
    const r = await d1Query(q);
    if (!r.ok) return { ok: false, at: i + 1, of: queries.length };
    rows.push(...r.rows);
  }
  return { ok: true, rows, queries: queries.length };
}

/** The UTC stamp of a time, like the export's: 20261129T120000Z. */
const stampOf = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

const checksumOfKeys = (keys) => short(sha256([...keys].sort().join("\n")));

// ---- the run --------------------------------------------------------------------------------------------------

/** How many times a read from R2 is tried, how long each try may take, and the waits before tries 2 to 4. */
export const DOWNLOAD_TRIES = 4;
export const DOWNLOAD_WAITS_MS = [15_000, 30_000, 60_000];
export const ARCHIVE_TIMEOUT_MS = 8 * 60_000;
export const OBJECT_TIMEOUT_MS = 2 * 60_000;

/**
 * Makes a piece of wrangler's output safe for a public log: ANSI codes gone, the key, each path segment of it,
 * the file and folder paths, any path-like word, export stamps, the bucket names, long ids, emails and URLs replaced by [x], whitespace collapsed,
 * at most the last 200 characters.
 */
export function scrubTail(
  text,
  { key = "", file = "", dir = "", buckets = [EXPORT_BUCKET, STAGING_BUCKET, PRODUCTION_BUCKET] } = {},
) {
  let t = String(text ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const names = [file, dir, key, ...buckets, ...String(key).split("/")].filter((n) => n && n.length >= 2);
  for (const n of [...new Set(names)].sort((a, b) => b.length - a.length)) t = t.split(n).join("[x]");
  t = t
    .replace(/https?:\/\/\S+/gi, "[x]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[x]")
    .replace(/\b\d{8}T\d{6}Z\b/g, "[x]")
    .replace(/[\w.@~-]*(?:\/[\w.@~-]+)+/g, "[x]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[x]")
    .replace(/\s+/g, " ")
    .trim();
  return t.slice(-200);
}

/**
 * Reads one object of the export, with the time limit and the tries described at the top of this file.
 * Returns the last answer of getObject (ok, denied, notFound). Stops at once on ok, denied or notFound.
 * Each failed try prints "download try N of 4: exit CODE, TAIL" with nothing that names the object.
 */
export async function getWithRetry(deps, key, file, { name } = {}) {
  const timeoutMs = String(name ?? key).endsWith(".tar.gz") ? ARCHIVE_TIMEOUT_MS : OBJECT_TIMEOUT_MS;
  let r = { ok: false };
  for (let n = 1; n <= DOWNLOAD_TRIES; n++) {
    if (n > 1) await deps.sleep(DOWNLOAD_WAITS_MS[n - 2]);
    r = await deps.getObject(key, file, { timeoutMs });
    if (r.ok || r.denied || r.notFound) return r;
    const tail = scrubTail(r.tail ?? "", { key, file, dir: deps.dir });
    deps.log(`download try ${n} of ${DOWNLOAD_TRIES}: exit ${r.status ?? "unknown"}, ${tail || "no output"}`);
  }
  return { ...r, failedTries: DOWNLOAD_TRIES };
}

/**
 * The whole run, with every outside call passed in so a test can fake them. deps:
 *   getObject(key, file, { timeoutMs })  read an object of the export into a file -> { ok, denied, notFound, status, tail }
 *   sleep(ms)               wait between two tries of a download
 *   d1Query(sql)            run a SELECT                              -> { ok, denied, rows }
 *   d1File(file)            run a SQL file                            -> { ok, denied, cause, raw } (cause: d1Cause, raw: wrangler's own text
 *                           with the token replaced, both only when it failed; raw never reaches the log)
 *   keepRaw(key, text)      put a failed file's raw text into the private export bucket -> { ok, status, local }
 *   r2Put(key, file, type)  put into the staging bucket               -> { ok, denied }
 *   r2Get(key, file)        read back from the staging bucket         -> { ok }
 *   untar(file, dir)        unpack a tar.gz part                      -> { ok }
 *   dir, now(), log(line)
 * Returns { outcome: "dry run" | "complete" }.
 */
export async function run({ dryRun, target, mode = "full", deps }) {
  const { d1Query, d1File, r2Put, r2Get, untar, dir, log } = deps;
  const tgt = Object.hasOwn(TARGETS, target) ? TARGETS[target] : null;
  if (!tgt) throw new CopyError("refused: unknown target");
  if (!MODES.includes(mode)) throw new CopyError("refused: unknown mode");
  const { strict, label } = tgt;
  const delta = mode === "delta";
  const where = target === "local-fixture" ? "local fixture" : `${tgt.db} and ${tgt.bucket}`;
  log(`target: ${where}, ${mode}, ${dryRun ? "dry run" : "write run"}`);

  // (a) the complete export: the pointer, then the manifest, then every file checked against the manifest
  const fetchText = async (key, name) => {
    const f = join(dir, "dl", name);
    mkdirSync(dirname(f), { recursive: true });
    const r = await getWithRetry(deps, key, f, { name });
    if (!r.ok) throw new CopyError(r.denied ? "refused: the token may not read R2" : r.notFound ? "refused: no complete export" : `refused: download of ${name} failed after ${DOWNLOAD_TRIES} tries`);
    return { file: f, text: readFileSync(f, "utf8") };
  };
  let pointer;
  try {
    pointer = JSON.parse((await fetchText("exports/latest-complete.json", "latest-complete.json")).text);
  } catch (e) {
    if (e instanceof CopyError) throw e;
    throw new CopyError("refused: no complete export");
  }
  if (!/^\d{8}T\d{6}Z$/.test(pointer?.stamp ?? "")) throw new CopyError("refused: no complete export");
  const prefix = `exports/${pointer.stamp}`;
  let manifest;
  try {
    manifest = JSON.parse((await fetchText(`${prefix}/manifest.json`, "manifest.json")).text);
  } catch (e) {
    if (e instanceof CopyError) throw e;
    throw new CopyError("refused: no complete export");
  }
  const items = manifest?.tables?.items;
  if (!Array.isArray(items) || !items.length || manifest.tables.missingExpected?.length)
    throw new CopyError("refused: no complete export");
  for (const it of items) {
    if (!D1_SCHEMA[it.name]) throw new CopyError(`refused: ${it.name} is not in the D1 schema`);
    if (it.exported !== it.rows) throw new CopyError(`refused: ${it.name} was exported with ${it.exported} of ${it.rows} rows`);
  }
  if (strict) {
    const have = new Set(items.map((i) => i.name));
    const lacking = EXPECTED_TABLES.filter((t) => !have.has(t));
    if (lacking.length) throw new CopyError(`refused: the export lacks ${lacking.length} expected table(s)`);
  }
  log(`export ${pointer.stamp}: ${items.length} tables, ${manifest.rows} rows, ${manifest.auth?.users ?? 0} users, ${(manifest.storage ?? []).reduce((n, s) => n + s.files, 0)} files`);

  const sums = new Map((manifest.objects ?? []).map((o) => [o.name, o.sha256]));
  const download = async (name) => {
    const f = join(dir, "dl", name);
    mkdirSync(dirname(f), { recursive: true });
    const r = await getWithRetry(deps, `${prefix}/${name}`, f, { name });
    if (!r.ok) {
      if (r.denied) throw new CopyError("refused: the token may not read R2");
      if (r.notFound) throw new CopyError(`refused: ${name} is missing from the export`);
      throw new CopyError(`refused: download of ${name} failed after ${DOWNLOAD_TRIES} tries`);
    }
    if (!sums.has(name) || shaFile(f) !== sums.get(name)) throw new CopyError(`refused: checksum differs for ${name}`);
    return f;
  };

  // (b) the target D1 must hold the tables first. Production gets migrations/d1 on a write run (OPS-367).
  const names = loadOrder(items.map((i) => i.name));
  const listTables = async () => {
    const have = await d1Query(`SELECT name AS t FROM sqlite_master WHERE type = 'table'`);
    if (!have.ok) throw new CopyError(have.denied ? "refused: the token may not edit D1" : `refused: ${label} D1 could not be read`);
    return new Set(have.rows.map((r) => r.t));
  };
  let present = await listTables();
  const lacking = () => [AUTH_TABLE, ...names].filter((t) => !present.has(t));
  let schemaPending = false;
  if (lacking().length && tgt.applySchema) {
    const schema = deps.schemaFiles ?? SCHEMA_FILES;
    if (dryRun) {
      schemaPending = true;
      log(`dry run: ${label} D1 lacks ${lacking().length} table(s), a write run applies the schema first (${schema.length} files)`);
    } else {
      for (const [i, f] of schema.entries()) {
        const r = d1File(f);
        if (!r.ok) throw new CopyError(r.denied ? "refused: the token may not edit D1" : `the schema failed (file ${i + 1} of ${schema.length}): ${r.cause || "no cause given"}`);
      }
      log(`applied the schema: ${schema.length} files`);
      present = await listTables();
    }
  }
  if (!schemaPending) {
    if (!present.has(AUTH_TABLE)) throw new CopyError(`refused: ${label} D1 lacks the auth tables, apply 0002_auth.sql (OPS-457)`);
    const noTable = names.filter((t) => !present.has(t));
    if (noTable.length) throw new CopyError(`refused: ${label} D1 lacks ${noTable.length} table(s), apply migrations/d1/0001_schema.sql`);
  }

  // (c) read everything into memory and turn it into statements before one byte is written
  const data = new Map();
  for (const it of items) {
    const rows = JSON.parse(readFileSync(await download(it.file), "utf8"));
    if (!Array.isArray(rows) || rows.length !== it.rows) throw new CopyError(`refused: ${it.name} holds ${rows?.length} rows, the manifest says ${it.rows}`);
    data.set(it.name, rows);
    log(`table ${it.name}: export ${rows.length}`);
  }
  const statements = [];
  const how = { insertOnly: delta };
  const prep = (t, row) => (tgt.mask ? maskRow(t, row) : row);
  // MMG-M5: on staging people's details are masked before they become statements (maskRow). The keys stay, so verify
  // still holds. Production gets the rows as they are.
  for (const t of names)
    for (const row of data.get(t)) statements.push({ table: t, sql: upsertStatement(t, prep(t, row), undefined, undefined, how) });
  const masked = names.filter((t) => MASKED_TABLES.includes(t) && data.get(t).length);
  if (masked.length && tgt.mask) log(`masked for staging: ${masked.map((t) => `${t} ${data.get(t).length}`).join(", ")}`);
  if (!tgt.mask) log("not masked: production gets the rows as they are");
  // OPS-554: a generated column is left to D1. Names only, no value.
  for (const t of names) {
    const left = (GENERATED_COLUMNS[t] ?? []).filter((c) => data.get(t).some((r) => c in r));
    if (left.length) log(`table ${t}: ${left.length} generated column${left.length === 1 ? "" : "s"} left to D1 (${left.join(", ")})`);
  }

  const authFile = JSON.parse(readFileSync(await download(manifest.auth.file), "utf8"));
  const auth = authRowsFromSupabase(authFile.users, deps.now());
  const authStatements = auth.users.map((u) => ({ table: AUTH_TABLE, sql: upsertStatement(AUTH_TABLE, u, undefined, undefined, how) }));
  log(`auth users: export ${authFile.users.length}, to load ${auth.users.length}, invites ${auth.needInvite.length}`);

  const media = [];
  for (const s of manifest.storage ?? []) {
    if (!s.files) continue;
    const index = JSON.parse(readFileSync(await download(s.index), "utf8"));
    if (index.length !== s.files) throw new CopyError(`refused: the file index of ${s.bucket} holds ${index.length} files, the manifest says ${s.files}`);
    const root = join(dir, "media", s.bucket);
    mkdirSync(root, { recursive: true });
    for (const part of s.parts) {
      const f = await download(part);
      if (!untar(f, root).ok) throw new CopyError(`refused: ${part} could not be unpacked`);
    }
    for (const e of index) {
      const f = join(root, e.file);
      if (!existsSync(f) || shaFile(f) !== e.sha256) throw new CopyError(`refused: a file of ${s.bucket} differs from its checksum`);
      media.push({ key: r2KeyOf(s.bucket, e.name), file: f, sha256: e.sha256, type: contentTypeOf(e.name) });
    }
    log(`media ${s.bucket}: export ${index.length}, checksums equal`);
  }
  log(`checks done: ${statements.length} table rows, ${authStatements.length} users, ${media.length} files`);

  // What D1 holds now, against the export: keys the export has that D1 lacks (to load) and keys D1 has that the export
  // lacks (written by the site). OPS-554: read in a dry run too (a SELECT, nothing written).
  const keysOf = new Map(names.map((t) => [t, pkStrings(data.get(t), D1_SCHEMA[t].pk)]));
  const compare = (rows) => {
    const got = new Map(names.map((t) => [t, new Set()]));
    for (const r of rows) got.get(r.t)?.add(String(r.k));
    return names.map((t) => {
      const exp = new Set(keysOf.get(t));
      const d1 = got.get(t);
      let missing = 0;
      let extra = 0;
      for (const k of exp) if (!d1.has(k)) missing++;
      for (const k of d1) if (!exp.has(k)) extra++;
      return { t, exp: exp.size, d1: d1.size, missing, extra, equal: missing === 0 && extra === 0 && checksumOfKeys([...exp]) === checksumOfKeys([...d1]) };
    });
  };
  let before = null;
  // Read before a write only where it decides something: production (the refusal below) and delta (what is new).
  if (!schemaPending && (dryRun || delta || target === "production")) {
    const seen = await readKeysBack(d1Query, names);
    if (!seen.ok) throw new CopyError(`${dryRun ? "dry run" : "refused"}: the ${label} tables could not be read back (query ${seen.at} of ${seen.of})`);
    before = compare(seen.rows);
    log(`${dryRun ? "dry run: " : ""}read back ${label} keys, ${names.length} tables in ${seen.queries} queries, ${seen.rows.length} keys`);
    const toLoad = before.reduce((n, b) => n + b.missing, 0);
    const extra = before.filter((b) => b.extra);
    if (delta) log(`delta: ${toLoad} row(s) of the export are not in D1 yet, the rest are kept as they are`);
    if (extra.length) log(`D1 holds keys the export lacks: ${extra.map((b) => `${b.t} ${b.extra}`).join(", ")}`);
    if (target === "production" && !delta && extra.length)
      throw new CopyError("refused: the production database already holds rows the export lacks, the site has written to it; use mode delta");
  }

  if (dryRun) {
    const rows = delta && before ? before.reduce((n, b) => n + b.missing, 0) : statements.length;
    log(`dry run: would ${delta ? "insert" : "write"} ${rows} rows in ${names.length} tables, ${authStatements.length} users and ${media.length} files`);
    log("dry run: nothing written");
    return { outcome: "dry run" };
  }

  // (d) write: tables in key order, then the users, then the files
  const files = [...packStatements(statements), ...packStatements(authStatements)];
  const runStamp = stampOf(deps.now());
  let n = 0;
  for (const file of files) {
    const f = join(dir, `load-${++n}.sql`);
    writeFileSync(f, file.sql);
    const r = d1File(f);
    rmSync(f, { force: true });
    const where = `file ${n} of ${files.length}, tables: ${file.tables.join(", ")}`;
    if (!r.ok && !r.denied) {
      // OPS-554: the size of the file, and the raw text kept privately. The public log gets numbers and a key only.
      log(`file ${n}: ${file.statements} statements, largest ${file.largest.bytes} bytes (table ${file.largest.table})`);
      if (typeof r.raw === "string" && deps.keepRaw) {
        const key = `diagnostics/${runStamp}/load-file-${n}.txt`;
        const kept = await deps.keepRaw(key, r.raw);
        if (kept.local) log("raw output not kept: local fixture");
        else if (kept.ok) log(`raw output of file ${n} kept privately: ${key} (${r.raw.length} characters)`);
        else log(`raw output of file ${n} could not be kept (exit ${kept.status ?? "unknown"})`);
      }
    }
    if (!r.ok) throw new CopyError(r.denied ? "refused: the token may not edit D1" : `the load failed (${where}): ${r.cause || "no cause given"}`);
    log(`loaded file ${n} of ${files.length} (tables: ${file.tables.join(", ")})`);
  }
  log(`loaded ${n} SQL file(s)`);
  // Delta: a file already in the bucket is kept as it is (an admin may have replaced it on the site), like a row.
  const kept = new Set();
  for (const m of media) {
    if (delta) {
      const f = join(dir, "exists.bin");
      rmSync(f, { force: true });
      if (r2Get(m.key, f).ok) {
        kept.add(m.key);
        continue;
      }
    }
    const p = r2Put(m.key, m.file, m.type);
    if (!p.ok) throw new CopyError(p.denied ? "refused: the token may not write R2" : `a file could not be put into the ${label} bucket`);
  }
  if (delta) log(`delta: ${media.length - kept.size} file(s) put, ${kept.size} already in the bucket kept as they are`);

  // (e) verify both sides: the keys of every row, not only the counts. Full: equal. Delta: every export key is in D1.
  const back = await readKeysBack(d1Query, names);
  if (!back.ok) throw new CopyError(`verify failed: the ${label} tables could not be read back (query ${back.at} of ${back.of})`);
  let bad = 0;
  for (const c of compare(back.rows)) {
    const match = delta ? c.missing === 0 : c.equal;
    if (!match) bad++;
    log(`table ${c.t}: export ${c.exp}, d1 ${c.d1}, ${delta ? `in d1 ${match ? "yes" : "no"}, d1 only ${c.extra}` : `match ${match ? "yes" : "no"}`}`);
  }
  const usersBack = await d1Query(`SELECT CAST(id AS TEXT) AS k FROM ${AUTH_TABLE}`);
  const wantUsers = auth.users.map((u) => u.id);
  const usersMatch = usersBack.ok && wantUsers.every((id) => usersBack.rows.some((r) => String(r.k) === id));
  if (!usersMatch) bad++;
  log(`auth users: export ${authFile.users.length}, d1 ${usersBack.ok ? usersBack.rows.length : "unreadable"}, invites ${auth.needInvite.length}`);

  let filesEqual = 0;
  for (const m of media) {
    const f = join(dir, "readback.bin");
    rmSync(f, { force: true });
    const got = r2Get(m.key, f).ok && existsSync(f);
    // Delta: a kept file only has to be there; every file put has to equal the export.
    if (got && (kept.has(m.key) || shaFile(f) === m.sha256)) filesEqual++;
  }
  const mediaMatch = filesEqual === media.length;
  if (!mediaMatch) bad++;
  log(`media: export ${media.length}, r2 ${filesEqual}${delta ? ` (kept ${kept.size})` : ""}, ${delta ? "in r2" : "match"} ${mediaMatch ? "yes" : "no"}`);

  if (bad) throw new CopyError(`verify failed: ${bad} check(s) did not match`);
  if (!strict) log(`copy fixture: ${names.length} tables match, ${auth.users.length} users, ${media.length} files`);
  log("copy complete");
  return { outcome: "complete" };
}

// ---- the real calls -------------------------------------------------------------------------------------------

const DENIED = /\b403\b|not authorized|authentication error|permission|10000\b|10042\b/i;
/** Wrangler's words for an object that is not there (only these make a download "missing"). */
const NOT_FOUND = /\b404\b|NoSuchKey|does not exist|not found/i;

const OUTPUT_KEEP = 1024 * 1024;
const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

/** The most characters of a failed file's raw text that are kept (OPS-554). */
export const RAW_KEEP = 1_000_000;

/** A text with the values of the Cloudflare token and account id replaced by [x] (they never travel in argv, but a tool may echo them). */
export function withoutSecrets(text, env = process.env) {
  let t = String(text ?? "");
  for (const v of [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID])
    if (v && v.length >= 8) t = t.split(v).join("[x]");
  return t;
}

/**
 * Runs a command with a time limit and answers like spawnSync ({ status, signal, stdout, stderr, error }).
 * The command runs in its own process group, so a wrapper such as `pnpm exec` and the wrangler it starts are one
 * group. On timeout the whole group gets SIGKILL (on Windows, taskkill /T kills the tree), and the answer comes only
 * once every process of the group is gone: nothing of a timed-out try can still write a file when the next try starts.
 */
export function runKillable(cmd, args, { env = process.env, timeoutMs, groupGoneWithinMs = 10_000 } = {}) {
  const win = process.platform === "win32";
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError;
    const child = spawn(cmd, args, { env, detached: !win, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout = (stdout + d).slice(-OUTPUT_KEEP)));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr = (stderr + d).slice(-OUTPUT_KEEP)));
    const killTree = () => {
      if (!child.pid) return;
      if (win) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // the group is already gone
        }
    };
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree();
        }, timeoutMs)
      : undefined;
    child.on("error", (err) => (spawnError = err));
    child.on("close", async (status, signal) => {
      clearTimeout(timer);
      if (timedOut && !win && child.pid) {
        // "close" means the pipes are shut; a process that let go of them could still be alive, so wait for the group.
        const until = Date.now() + groupGoneWithinMs;
        while (groupAlive(child.pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      }
      const error = timedOut ? Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) : spawnError;
      resolve({ status: timedOut ? null : status, signal, stdout, stderr, error });
    });
  });
}

/**
 * Build the wrangler calls. The token travels in the environment, never in argv.
 * `wrangler` is the command that starts wrangler; a test passes a stand-in.
 */
export function realDeps(dir, target, env = process.env, { wrangler = ["pnpm", "exec", "wrangler"] } = {}) {
  const tgt = Object.hasOwn(TARGETS, target) ? TARGETS[target] : null;
  if (!tgt) throw new CopyError("refused: unknown target");
  const local = target === "local-fixture";
  const state = join(process.cwd(), ".wrangler", "state-copy");
  const [wrCmd, ...wrPre] = wrangler;
  const wr = (args, options = {}) =>
    spawnSync(wrCmd, [...wrPre, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env, ...options });
  const d1Args = local
    ? ["d1", "execute", "DB", "--local", "--persist-to", state, "--config", "cloudflare/wrangler.d1-ci.jsonc"]
    : ["d1", "execute", tgt.db, "--remote"];
  const r2Args = local ? ["--local", "--persist-to", state] : ["--remote"];
  const bucket = tgt.bucket;
  const fixtureDir = env.FIXTURE_EXPORT_DIR;
  const parseRows = (stdout) => {
    const at = stdout.search(/^\[\s*\{/m);
    if (at < 0) return [];
    const parsed = JSON.parse(stdout.slice(at));
    return parsed.flatMap((p) => p.results ?? []);
  };
  return {
    dir,
    now: () => new Date(),
    log: (l) => console.log(l),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    getObject: async (key, file, { timeoutMs = OBJECT_TIMEOUT_MS } = {}) => {
      if (local) {
        const src = join(fixtureDir ?? "", key);
        if (!fixtureDir || !existsSync(src)) return { ok: false, notFound: true };
        writeFileSync(file, readFileSync(src));
        return { ok: true };
      }
      rmSync(file, { force: true }); // a half-written file of an earlier try is never kept
      const r = await runKillable(wrCmd, [...wrPre, "r2", "object", "get", `${EXPORT_BUCKET}/${key}`, "--file", file, "--remote"], {
        env,
        timeoutMs,
      });
      if (r.error?.code === "ETIMEDOUT") rmSync(file, { force: true }); // the group is gone, so what it left is dropped
      const out = `${r.stdout}\n${r.stderr}`;
      const denied = DENIED.test(out);
      const timedOut = r.error?.code === "ETIMEDOUT";
      const ok = r.status === 0 && existsSync(file);
      const status = timedOut ? "timeout" : (r.status ?? r.signal ?? "unknown");
      const notFound = !ok && !denied && !timedOut && NOT_FOUND.test(out);
      return { ok, denied, notFound, status, tail: ok ? "" : scrubTail(r.stderr || r.stdout || String(r.error?.message ?? ""), { key, file, dir }) };
    },
    d1Query: (sql) => {
      const r = wr([...d1Args, "--command", sql, "--json"]);
      if (r.status !== 0) return { ok: false, denied: DENIED.test(`${r.stdout}\n${r.stderr}`) };
      try {
        return { ok: true, rows: parseRows(r.stdout) };
      } catch {
        return { ok: false };
      }
    },
    d1File: (file) => {
      const r = wr([...d1Args, "--file", file, "--json"]);
      const out = `${r.stdout}\n${r.stderr}`;
      const failed = r.status !== 0;
      return {
        ok: !failed,
        denied: DENIED.test(out),
        cause: failed ? d1Cause(out, r.status ?? r.signal ?? "unknown") : "",
        raw: failed ? withoutSecrets(out, env).slice(0, RAW_KEEP) : undefined, // for keepRaw only, never for the log
      };
    },
    // OPS-554: wrangler's own text of a failed load file goes to the private export bucket, never to the public log.
    keepRaw: (key, text) => {
      if (local) return { ok: false, local: true };
      const f = join(dir, "raw-output.txt");
      writeFileSync(f, text);
      const r = wr(["r2", "object", "put", `${EXPORT_BUCKET}/${key}`, "--file", f, "--content-type", "text/plain", "--remote"]);
      rmSync(f, { force: true });
      return { ok: r.status === 0, status: r.status ?? r.signal ?? "unknown" };
    },
    r2Put: (key, file, type) => {
      const r = wr(["r2", "object", "put", `${bucket}/${key}`, "--file", file, "--content-type", type, ...r2Args]);
      return { ok: r.status === 0, denied: DENIED.test(`${r.stdout}\n${r.stderr}`) };
    },
    r2Get: (key, file) => {
      const r = wr(["r2", "object", "get", `${bucket}/${key}`, "--file", file, ...r2Args]);
      return { ok: r.status === 0 };
    },
    untar: (file, to) => ({ ok: spawnSync("tar", ["-xzf", file, "-C", to]).status === 0 }),
  };
}

async function main() {
  const target = process.env.COPY_TARGET || "staging";
  const mode = process.env.COPY_MODE || "full";
  const dryRun = (process.env.DRY_RUN ?? "true") !== "false";
  if (!Object.hasOwn(TARGETS, target)) throw new CopyError("refused: unknown target");
  if (!MODES.includes(mode)) throw new CopyError("refused: unknown mode");
  if (target !== "local-fixture")
    for (const v of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"])
      if (!process.env[v]) throw new CopyError(`refused: ${v} is not set`);
  const dir = mkdtempSync(join(tmpdir(), "staging-copy-"));
  try {
    await run({ dryRun, target, mode, deps: realDeps(dir, target) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    // Our own messages only; any other error can quote a host, a key or a row.
    const msg = err instanceof CopyError ? err.message : `failed (${typeof err?.code === "string" ? err.code : "no code"})`;
    console.error(`staging-copy ${msg}`);
    process.exit(1);
  });
}
