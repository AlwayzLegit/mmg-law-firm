// A made-up export for the staging copy tool's tests and its CI step (OPS-466).
// It has the shape scripts/supabase-export/export.mjs writes, with three tables, two Auth users and two media
// files. No real data: every value is invented.
//
//   node scripts/staging-copy/fixture.mjs [dir]   writes the export under [dir]/exports/[stamp]/ and prints the dir
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const STAMP = "20261129T000000Z";
const sha = (b) => createHash("sha256").update(b).digest("hex");

export const COUNTIES = [
  { id: "c-1", slug: "fixture-one", name: "Fixture One", short_name: "One", is_published: true, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" },
  { id: "c-2", slug: "fixture-two", name: "Fixture Two", short_name: "Two", is_published: false, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" },
]; // prettier-ignore
export const CITIES = [
  { id: "t-1", county_id: "c-1", slug: "fixture-city", name: "It's a Fixture City", is_incorporated: true, is_published: true, is_priority: false, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" },
]; // prettier-ignore
export const REDIRECTS = [
  { id: "r-1", source_path: "/old", destination: "/new", permanent: true, created_at: "2026-01-01T00:00:00.000Z" },
]; // prettier-ignore
export const USERS = [
  { id: "u-1", email: "One@Example.test", email_confirmed_at: "2026-01-01T00:00:00Z", raw_user_meta_data: { full_name: "User One" }, created_at: "2026-01-01T00:00:00Z" },
  { id: "u-2", email: "two@example.test", raw_user_meta_data: {}, created_at: "2026-01-02T00:00:00Z" },
]; // prettier-ignore

/**
 * Writes the fixture and returns { root, prefix, manifest }. `extra` adds more made-up tables ({ name: rows }), for a
 * test that needs more than 5 tables (D1's compound SELECT limit, OPS-554); the default export stays at three tables,
 * as the CI step "Staging copy against a local D1" expects.
 */
export function buildFixtureExport(root = mkdtempSync(join(tmpdir(), "staging-copy-fixture-")), extra = {}) {
  const prefix = join(root, "exports", STAMP);
  mkdirSync(join(prefix, "tables"), { recursive: true });
  const objects = [];
  const put = (name, content) => {
    const f = join(prefix, name);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, content);
    objects.push({ name, bytes: statSync(f).size, sha256: sha(readFileSync(f)) });
    return f;
  };
  const tables = { counties: COUNTIES, cities: CITIES, redirects: REDIRECTS, ...extra };
  const items = Object.entries(tables).map(([name, rows]) => {
    put(`tables/${name}.json`, JSON.stringify(rows));
    return { name, rows: rows.length, exported: rows.length, file: `tables/${name}.json` };
  });
  put("auth-users.json", JSON.stringify({ hashes: false, users: USERS }));

  // two media files in the "media" bucket, packed as export.mjs packs them: a tar.gz part and an index
  const work = mkdtempSync(join(tmpdir(), "staging-copy-media-"));
  const files = [
    { name: "a.png", body: Buffer.from("fixture image a") },
    { name: "folder/b.jpg", body: Buffer.from("fixture image b") },
  ];
  const index = files.map((f) => {
    const rel = join("objects", f.name);
    mkdirSync(dirname(join(work, rel)), { recursive: true });
    writeFileSync(join(work, rel), f.body);
    return { name: f.name, file: rel, bytes: f.body.length, sha256: sha(f.body) };
  });
  put("storage-media-index.json", JSON.stringify(index));
  const part = join(prefix, "storage-media-part-001.tar.gz");
  const r = spawnSync("tar", ["-czf", part, "-C", work, "-T", "-"], { input: index.map((e) => e.file).join("\n") });
  if (r.status !== 0) throw new Error("fixture: tar failed");
  objects.push({ name: "storage-media-part-001.tar.gz", bytes: statSync(part).size, sha256: sha(readFileSync(part)) });

  const manifest = {
    stamp: STAMP,
    exportedAt: "2026-11-29T00:00:00.000Z",
    tables: { listed: items.length, expected: 27, missingExpected: [], notExpected: [], items },
    rows: items.reduce((n, i) => n + i.rows, 0),
    auth: { users: USERS.length, hashes: false, file: "auth-users.json" },
    storage: [{ bucket: "media", files: files.length, bytes: index.reduce((n, e) => n + e.bytes, 0), index: "storage-media-index.json", parts: ["storage-media-part-001.tar.gz"] }],
    objects,
  }; // prettier-ignore
  writeFileSync(join(prefix, "manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(root, "exports", "latest-complete.json"), JSON.stringify({ stamp: STAMP, manifest: `exports/${STAMP}/manifest.json` }));
  return { root, prefix, manifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { root } = buildFixtureExport(process.argv[2]);
  console.log(root);
}
