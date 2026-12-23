#!/usr/bin/env node
// Refreshes the copy of ONE live blog post on mmg-lawfirm.com (OPS-565).
//
//   node scripts/blog-drafter/refresh.mjs <refresh-slug.json> --dry-run --offline   fixtures only, no key, no network
//   node scripts/blog-drafter/refresh.mjs <refresh-slug.json> --dry-run             live brief and posts, read-only
//   node scripts/blog-drafter/refresh.mjs <refresh-slug.json>                       real run: check, save old words, PATCH, read back
//
// Where draft.mjs only files new drafts, this mode changes a post that is
// already published, at the same address, on the owner's answer A of
// 2026-12-23 (OPS-565): the Crew sends the new words once they pass the
// written quality check, and the attorney reads the live post afterwards.
// The old words are written to the job summary BEFORE the change, so one PATCH
// puts them back.
//
// What it will do: PATCH title, meta_description, excerpt and body_md of a post
// that is published, and nothing else. It never sends is_published,
// published_at, review_status, author_name or the slug, and it refuses a file
// that carries any field outside REFRESH_FILE_FIELDS. primary_keyword, tags and
// desk are read by the quality check only and never sent. The key comes from
// MMG_API_KEY and is never printed.
//
// The same checks as a new draft run first, in every mode: validate() against
// the live brief and the 17 points of quality-check.mjs. One refresh per run.
// The cap (draft.mjs CAP) is read and a refresh is refused while it is reached,
// but a refresh creates no post, so it adds nothing to the count.
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CAP, FORBIDDEN_FIELDS, SITE, WINDOW_DAYS, api, capCheck, capLine, listAllPosts, validate } from "./draft.mjs";
import { formatLine, runCheck, summaryLine } from "./quality-check.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The only fields a refresh file may carry. */
export const REFRESH_FILE_FIELDS = ["slug", "title", "meta_description", "excerpt", "body_md", "primary_keyword", "tags", "desk"];
/** The only fields a refresh sends to the site. */
export const PATCH_FIELDS = ["title", "meta_description", "excerpt", "body_md"];

const words = (s) => String(s ?? "").split(/\s+/).filter(Boolean).length;

/** Problems with the shape of a refresh file, before anything is read from the site. */
export function refreshFileProblems(file) {
  const problems = [];
  if (!file || typeof file !== "object" || Array.isArray(file)) return ["the refresh file is not a JSON object"];
  for (const k of Object.keys(file)) {
    if (FORBIDDEN_FIELDS.includes(k)) problems.push(`field not allowed in a refresh file: ${k}`);
    else if (!REFRESH_FILE_FIELDS.includes(k)) problems.push(`field not allowed in a refresh file: ${k} (allowed: ${REFRESH_FILE_FIELDS.join(", ")})`);
  }
  for (const k of PATCH_FIELDS) if (typeof file[k] !== "string" || !file[k].trim()) problems.push(`${k} is required in a refresh file`);
  return problems;
}

/** The published post with this slug, or undefined. A draft or an unpublished post never matches. */
export function findPublished(posts, slug) {
  return (posts ?? []).find((p) => p.slug === slug && p.is_published === true);
}

/** The body of the PATCH: the four copy fields, nothing else. */
export function buildPatch(file) {
  const patch = {};
  for (const k of PATCH_FIELDS) patch[k] = file[k];
  return patch;
}

/** The post's current copy fields, as sent back by PATCH to put them back. */
export function previousFields(post) {
  const prev = {};
  for (const k of PATCH_FIELDS) prev[k] = post?.[k] ?? "";
  return prev;
}

/** Counts read from a stored body: h2 headings, dashes, words. */
export function bodyStats(md) {
  const text = String(md ?? "");
  return {
    h2: (text.match(/^## .+$/gm) || []).length,
    dashes: (text.match(/[\u2013\u2014]/g) || []).length,
    words: words(text),
  };
}

/** The job summary block that holds the old words, so one PATCH puts them back. */
export function previousSummary(slug, id, prev) {
  return [
    `**Previous copy of ${slug}** (post ${id}). To put it back: PATCH /api/admin/blog/${id} with this JSON as the body.`,
    "",
    "```json",
    JSON.stringify(prev, null, 2),
    "```",
  ].join("\n");
}

/** The line the proof reads. */
export function refreshLine({ slug, status, after, wordsBefore }) {
  return `refresh: ${slug} ${status}, h2 ${after.h2}, dashes ${after.dashes}, words ${wordsBefore} to ${after.words}`;
}

/**
 * The whole refresh, with its reads and writes injected so a test can run it
 * without a network. Throws an Error with the reason when it refuses.
 * deps: { api(method, path, {body}) -> {status, json}, pageStatus(slug) -> number,
 *         brief, posts, now, offline, dry, log(line), summary(text), fetchFn }
 */
export async function refresh(file, deps) {
  const { brief, posts, now = new Date(), offline = false, dry = false, log = () => {}, summary = () => {} } = deps;

  const shape = refreshFileProblems(file);
  if (shape.length) throw new Error(`not refreshed:\n  - ${shape.join("\n  - ")}`);

  const target = findPublished(posts, file.slug);
  const cap = capCheck(posts, now);
  log(capLine(cap));
  summary(`**${capLine(cap)}**`);
  if (brief.policy?.pause_drafting === true) log("note: drafting is paused on the site; a refresh creates no draft, so it goes on");

  const problems = validate(file, brief);
  const result = await runCheck(file, { brief, problems, offline, fetchFn: deps.fetchFn });
  const lines = result.checks.map(formatLine);
  for (const l of lines) log(l);
  log(summaryLine(result));
  summary(`Quality check:\n${lines.map((l) => `- ${l}`).join("\n")}\n\n**${summaryLine(result)}**`);
  const failed = result.checks.filter((c) => !c.pass).map(formatLine);

  if (!target) failed.push(`slug ${file.slug} is not a published post (a refresh changes a live post only)`);
  if (!dry) {
    if (String(file.slug).startsWith("sample-")) failed.push("sample slugs are never refreshed");
    if (!cap.allowed) failed.push(`cap reached, ${cap.count} drafts or posts in the last ${WINDOW_DAYS} days (limit ${CAP}), next slot opens ${cap.nextSlotAt.toISOString()}`);
  }
  if (failed.length) {
    summary(`Not refreshed:\n${failed.map((p) => `- ${p}`).join("\n")}`);
    throw new Error(`not refreshed:\n  - ${failed.join("\n  - ")}`);
  }

  const patch = buildPatch(file);
  const current = await deps.api("GET", `/api/admin/blog/${target.id}`);
  if (current.status !== 200 || !current.json?.post) throw new Error(`could not read the current post (${current.status})`);
  if (current.json.post.is_published !== true) throw new Error("the post is not published, so it is not refreshed");
  const prev = previousFields(current.json.post);
  const wordsBefore = words(prev.body_md);

  if (dry) {
    log(`dry run OK: ${file.slug}, would PATCH ${PATCH_FIELDS.length} fields (${PATCH_FIELDS.join(", ")}), words ${wordsBefore} to ${words(patch.body_md)}, nothing changed`);
    summary(`Dry run OK: ${file.slug}, would PATCH ${PATCH_FIELDS.join(", ")}, nothing changed`);
    return { dry: true, patch, wordsBefore };
  }

  // The old words are saved before anything is changed.
  summary(previousSummary(file.slug, target.id, prev));
  const patched = await deps.api("PATCH", `/api/admin/blog/${target.id}`, { body: patch });
  if (patched.status !== 200 || !patched.json?.post) throw new Error(`PATCH answered ${patched.status}${patched.json?.error ? ` (${patched.json.error})` : ""}`);
  const row = patched.json.post;
  if (row.is_published !== true) throw new Error("the post came back unpublished, which must never happen");
  const status = await deps.pageStatus(file.slug);
  const line = refreshLine({ slug: file.slug, status, after: bodyStats(row.body_md), wordsBefore });
  log(line);
  summary(`**${line}**`);
  return { dry: false, line, status, patch, previous: prev };
}

function fail(msg, code = 1) {
  console.error(`refresh: ${msg}`);
  process.exit(code);
}
function summaryOut(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

async function main() {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--"));
  if (!path) fail("usage: refresh.mjs <refresh-slug.json> [--dry-run [--offline]]");
  const file = readJson(resolve(path));
  const dry = args.includes("--dry-run");
  const offline = dry && args.includes("--offline");
  const key = process.env.MMG_API_KEY || "";

  let brief;
  let posts;
  let call;
  if (offline) {
    brief = readJson(resolve(HERE, "fixtures", "brief.json")).brief;
    posts = readJson(resolve(HERE, "fixtures", "refresh-posts.json")).posts;
    call = async (method, p) => {
      const id = p.split("/").pop();
      const post = posts.find((x) => x.id === id);
      return post ? { status: 200, json: { post } } : { status: 404, json: {} };
    };
    console.log("brief: fixture");
  } else {
    if (!key) fail("MMG_API_KEY is not set");
    const b = await api(key, "GET", "/api/admin/agent/brief?include=site_urls,history");
    if (b.status !== 200) fail(`brief answered ${b.status}`);
    brief = b.json.brief;
    posts = await listAllPosts(key);
    call = (method, p, o) => api(key, method, p, o);
    console.log(`brief: live, instructions v${brief.instructions?.version ?? "none"}`);
  }

  try {
    await refresh(file, {
      brief,
      posts,
      offline,
      dry,
      api: call,
      pageStatus: async (slug) => (await fetch(`${SITE}/blog/${slug}`, { redirect: "manual" })).status,
      log: (l) => console.log(l),
      summary: summaryOut,
    });
  } catch (e) {
    fail(e.message);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => fail(e.message));
}
