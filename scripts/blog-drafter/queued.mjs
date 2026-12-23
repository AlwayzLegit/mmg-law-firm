#!/usr/bin/env node
// Picks the script for the ONE file in the blog queue and runs it (OPS-785).
//
//   node scripts/blog-drafter/queued.mjs                                     real run on scripts/blog-drafter/queue
//   node scripts/blog-drafter/queued.mjs --dir <folder> --dry-run --offline  fixtures only, no key, no network
//
// The workflow "Draft queued blog post" calls this in place of a line of shell,
// so the choice below is the same code in the pull request check and in the
// real job, and is tested before it is wired in.
//
//   refresh-<slug>.json  ->  refresh.mjs   (changes the copy of a live post, OPS-565)
//   any other name       ->  draft.mjs     (files a new draft, as before)
//
// A file whose name starts with "refresh-" goes to refresh.mjs only when the
// name is refresh-<slug>.json for the slug inside the file. Any other
// "refresh-" file is refused with that reason, so a new draft whose slug merely
// begins with "refresh-" fails here and not with a confusing refresh error.
//
// This script reads no key. The script it starts inherits the environment, so
// MMG_API_KEY reaches it only from the workflow step that sets it.
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = resolve(HERE, "queue");

/** The queued post files: every .json name in the folder, nothing else. */
export const queuedNames = (names) => names.filter((n) => n.endsWith(".json")).sort();

/**
 * Chooses the script for the queue folder's single file.
 * names: the folder's file names. readSlug(name): the slug inside that file.
 * Returns { script, file } or throws an Error that says why not.
 */
export function pickRunner(names, readSlug) {
  const files = queuedNames(names);
  if (files.length !== 1) throw new Error(`expected exactly one queued post, found ${files.length}`);
  const file = files[0];
  if (!file.startsWith("refresh-")) return { script: "draft.mjs", file };
  const slug = readSlug(file);
  if (file !== `refresh-${slug}.json`) throw new Error(`refresh file name does not match its slug ${slug}`);
  return { script: "refresh.mjs", file };
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--dir");
  const dir = at === -1 ? DEFAULT_DIR : resolve(args[at + 1] ?? "");
  const passThrough = args.filter((a) => a === "--dry-run" || a === "--offline");

  let pick;
  try {
    pick = pickRunner(readdirSync(dir), (name) => JSON.parse(readFileSync(resolve(dir, name), "utf8")).slug);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }

  console.log(`route: ${pick.script} ${pick.file}`);
  const run = spawnSync(process.execPath, [resolve(HERE, pick.script), resolve(dir, pick.file), ...passThrough], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
