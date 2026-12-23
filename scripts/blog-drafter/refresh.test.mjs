import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PATCH_FIELDS, REFRESH_FILE_FIELDS, bodyStats, buildPatch, findPublished, previousFields, previousSummary, refresh, refreshFileProblems, refreshLine } from "./refresh.mjs";

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const brief = read("./fixtures/brief.json").brief;
const posts = read("./fixtures/refresh-posts.json").posts;
const file = () => read("./fixtures/refresh-sample.json");
const target = posts.find((p) => p.slug === "sample-refresh-post");

// A fake site: records every call, answers like the post routes do.
function fakeSite({ patchStatus = 200, published = true } = {}) {
  const calls = [];
  const summaries = [];
  const logs = [];
  return {
    calls,
    summaries,
    logs,
    deps: (extra = {}) => ({
      brief,
      posts,
      offline: true,
      log: (l) => logs.push(l),
      summary: (t) => summaries.push({ t, at: calls.length }),
      api: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        if (method === "GET") return { status: 200, json: { post: { ...target, is_published: published } } };
        return { status: patchStatus, json: patchStatus === 200 ? { post: { ...target, ...opts.body, is_published: true } } : { error: "boom" } };
      },
      pageStatus: async () => 200,
      ...extra,
    }),
  };
}
const patches = (site) => site.calls.filter((c) => c.method === "PATCH");

test("a passing refresh file builds a PATCH of the four copy fields only", async () => {
  const site = fakeSite();
  const f = { ...file(), slug: "sample-refresh-post" };
  const r = await refresh(f, site.deps({ dry: true }));
  assert.equal(r.dry, true);
  assert.deepEqual(Object.keys(r.patch), ["title", "meta_description", "excerpt", "body_md"]);
  assert.deepEqual(Object.keys(buildPatch({ ...f, tags: ["x"], primary_keyword: "k", desk: {}, slug: "s" })), PATCH_FIELDS);
  assert.equal(patches(site).length, 0, "a dry run sends no PATCH");
});

test("a real run PATCHes once, after saving the old fields to the summary, and prints the proof line", async () => {
  const site = fakeSite();
  // The slug starts with sample-, which a real run refuses, so run with a real-looking slug on a copy of the fixtures.
  const live = { ...target, slug: "a-live-post" };
  const f = { ...file(), slug: "a-live-post" };
  const deps = site.deps({ posts: [live], api: async (method, path, opts = {}) => {
    site.calls.push({ method, path, body: opts.body });
    if (method === "GET") return { status: 200, json: { post: live } };
    return { status: 200, json: { post: { ...live, ...opts.body, is_published: true } } };
  } });
  const r = await refresh(f, deps);
  assert.equal(patches(site).length, 1);
  assert.equal(patches(site)[0].path, `/api/admin/blog/${live.id}`);
  assert.deepEqual(Object.keys(patches(site)[0].body), PATCH_FIELDS);
  // The summary with the previous fields was written before the PATCH call.
  const saved = site.summaries.find((s) => s.t.includes("Previous copy of a-live-post"));
  assert.ok(saved, "previous fields are in the summary");
  assert.equal(saved.at, 1, "written after the GET (1 call) and before the PATCH");
  assert.ok(saved.t.includes(JSON.stringify(live.body_md).slice(1, -1).split("\\n")[0]));
  assert.match(r.line, /^refresh: a-live-post 200, h2 \d+, dashes 0, words \d+ to \d+$/);
  assert.equal(r.status, 200);
});

test("the summary holds the previous title, meta_description, excerpt and body_md as JSON", () => {
  const prev = previousFields(target);
  assert.deepEqual(Object.keys(prev), PATCH_FIELDS);
  const text = previousSummary("a-live-post", target.id, prev);
  const json = JSON.parse(text.split("```json\n")[1].split("\n```")[0]);
  assert.deepEqual(json, prev);
  assert.equal(json.body_md, target.body_md);
  assert.ok(text.includes(`PATCH /api/admin/blog/${target.id}`));
});

test("a file with a forbidden field is refused and nothing is sent", async () => {
  for (const f of ["is_published", "published_at", "review_status", "author_name", "allow_duplicate", "run_id"]) {
    const site = fakeSite();
    await assert.rejects(refresh({ ...file(), [f]: "x" }, site.deps()), new RegExp(`field not allowed in a refresh file: ${f}`));
    assert.equal(site.calls.length, 0);
  }
});

test("a field outside the file's list is refused, hero image and secondary keywords included", async () => {
  for (const f of ["hero_image_url", "secondary_keywords", "practice_area_ids", "subtitle", "topic_id"]) {
    assert.ok(!REFRESH_FILE_FIELDS.includes(f));
    assert.ok(refreshFileProblems({ ...file(), [f]: "x" }).some((p) => p.includes(f)), f);
  }
  assert.ok(refreshFileProblems({ ...file(), body_md: "" }).some((p) => /body_md is required/.test(p)));
  assert.deepEqual(refreshFileProblems(file()), []);
});

test("an em dash fails the quality check and nothing is sent", async () => {
  const site = fakeSite();
  const f = { ...file(), body_md: file().body_md + "\n\nA \u2014 dash." };
  await assert.rejects(refresh(f, site.deps()), /no_dashes: FAIL/);
  assert.equal(site.calls.length, 0);
});

test("a slug that is not a published post is refused", async () => {
  const site = fakeSite();
  await assert.rejects(refresh({ ...file(), slug: "no-such-post" }, site.deps()), /not a published post/);
  assert.equal(site.calls.length, 0);
  // A draft with that slug does not count either.
  const drafts = posts.map((p) => (p.slug === "sample-refresh-post" ? { ...p, is_published: false } : p));
  assert.equal(findPublished(drafts, "sample-refresh-post"), undefined);
  await assert.rejects(refresh(file(), site.deps({ posts: drafts })), /not a published post/);
});

test("a real run refuses a sample slug, and a reached cap", async () => {
  const site = fakeSite();
  await assert.rejects(refresh(file(), site.deps()), /sample slugs are never refreshed/);
  const now = new Date("2026-11-13T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  const crowded = [1, 2, 3].map((d, i) => ({ id: `x${i}`, slug: `p${i}`, is_published: true, created_at: new Date(now - d * day).toISOString() }));
  const live = { ...target, slug: "a-live-post" };
  await assert.rejects(refresh({ ...file(), slug: "a-live-post" }, site.deps({ posts: [live, ...crowded], now })), /cap reached, 3 drafts or posts/);
  assert.equal(patches(site).length, 0);
});

test("a failed PATCH is an error, and a post that is not published is not refreshed", async () => {
  const live = { ...target, slug: "a-live-post" };
  const f = { ...file(), slug: "a-live-post" };
  const bad = fakeSite({ patchStatus: 500 });
  await assert.rejects(refresh(f, bad.deps({ posts: [live], api: async (m) => (m === "GET" ? { status: 200, json: { post: live } } : { status: 500, json: { error: "boom" } }) })), /PATCH answered 500 \(boom\)/);
  const unpub = fakeSite();
  await assert.rejects(refresh(f, unpub.deps({ posts: [live], api: async () => ({ status: 200, json: { post: { ...live, is_published: false } } }) })), /not published/);
});

test("bodyStats and the proof line count h2, dashes and words", () => {
  assert.deepEqual(bodyStats("intro words\n\n## One\n\ntext \u2014 here\n\n## Two\n\nmore"), { h2: 2, dashes: 1, words: 10 });
  assert.equal(refreshLine({ slug: "s", status: 200, after: { h2: 11, dashes: 0, words: 1500 }, wordsBefore: 1400 }), "refresh: s 200, h2 11, dashes 0, words 1400 to 1500");
});
