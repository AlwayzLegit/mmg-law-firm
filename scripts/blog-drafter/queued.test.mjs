import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pickRunner, queuedNames } from "./queued.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const slugs = { "refresh-sample-refresh-post.json": "sample-refresh-post", "refresh-other.json": "sample-refresh-post" };
const readSlug = (name) => slugs[name] ?? name.replace(/\.json$/, "");

test("a draft file goes to draft.mjs", () => {
  assert.deepEqual(pickRunner(["sample-post.json"], readSlug), { script: "draft.mjs", file: "sample-post.json" });
});

test("refresh-<slug>.json with that slug goes to refresh.mjs", () => {
  assert.deepEqual(pickRunner(["refresh-sample-refresh-post.json"], readSlug), { script: "refresh.mjs", file: "refresh-sample-refresh-post.json" });
});

test("a refresh file whose name does not match its slug is refused, with the slug named", () => {
  assert.throws(() => pickRunner(["refresh-other.json"], readSlug), /refresh file name does not match its slug sample-refresh-post/);
});

test("a draft file named refresh-... for another slug is refused, not sent to a refresh", () => {
  assert.throws(() => pickRunner(["refresh-new-draft.json"], () => "new-draft-2"), /does not match its slug new-draft-2/);
});

test("no file and two files are refused with the words the shell step used", () => {
  assert.throws(() => pickRunner([], readSlug), /expected exactly one queued post, found 0/);
  assert.throws(() => pickRunner(["a.json", "b.json"], readSlug), /expected exactly one queued post, found 2/);
});

test("README.md and other non-json files do not count", () => {
  assert.deepEqual(queuedNames(["README.md", "notes.txt", "a.json"]), ["a.json"]);
  assert.throws(() => pickRunner(["README.md"], readSlug), /found 0/);
  assert.deepEqual(pickRunner(["README.md", "sample-post.json"], readSlug), { script: "draft.mjs", file: "sample-post.json" });
});

// The same offline runs the workflow does: no key, no network, nothing created.
function offlineRoute(copy) {
  const dir = mkdtempSync(join(tmpdir(), "queued-"));
  try {
    mkdirSync(dir, { recursive: true });
    copy(dir);
    const env = { ...process.env };
    delete env.MMG_API_KEY;
    return spawnSync(process.execPath, [join(HERE, "queued.mjs"), "--dir", dir, "--dry-run", "--offline"], { encoding: "utf8", env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("offline: a refresh file runs refresh.mjs and ends in its dry run line", () => {
  const run = offlineRoute((dir) => copyFileSync(join(HERE, "fixtures", "refresh-sample.json"), join(dir, "refresh-sample-refresh-post.json")));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /route: refresh\.mjs refresh-sample-refresh-post\.json/);
  assert.match(run.stdout, /dry run OK: sample-refresh-post, would PATCH 4 fields/);
});

test("offline: a draft file runs draft.mjs and ends in its dry run line", () => {
  const run = offlineRoute((dir) => copyFileSync(join(HERE, "sample-post.json"), join(dir, "sample-post.json")));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /route: draft\.mjs sample-post\.json/);
  assert.match(run.stdout, /dry run OK: sample-dry-run-post, draft payload valid/);
});

test("offline: a refused name exits 1 and starts no script", () => {
  const run = offlineRoute((dir) => writeFileSync(join(dir, "refresh-wrong.json"), JSON.stringify({ slug: "sample-refresh-post" })));
  assert.equal(run.status, 1);
  assert.match(run.stderr, /refresh file name does not match its slug sample-refresh-post/);
  assert.doesNotMatch(run.stdout, /route:/);
});
