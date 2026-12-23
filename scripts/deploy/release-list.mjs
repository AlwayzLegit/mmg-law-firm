#!/usr/bin/env node
// The daily production release list (OPS-729).
//
// .github/workflows/cloudflare-release.yml runs this once a day, before the
// owner's one click. It answers two questions from GitHub alone (no new key,
// no endpoint on the site):
//
//   1. What is live? The newest deployment of the GitHub environment
//      `cloudflare-production` whose newest status is `success` AND that an app
//      deploy made: the job `production / deploy` of cloudflare-release.yml or
//      the job `production-by-hand / deploy` of cloudflare-deploy.yml (OPS-784).
//      A newer deployment that still waits for the click, or failed, is passed
//      over; so is a success of Monitor deploy, Staging copy or the front-only
//      job, which use the same environment but ship no app.
//   2. What would ship? The commits from that deployment to HEAD_SHA, the OPS
//      refs in their first lines, and whether any changed file deploys, by the
//      same skip list a push uses (scripts/deploy-skip/check.mjs).
//
// It prints one summary line, one `live:` line naming the run and job picked,
// one `passed over:` line per success it did not count, and one line per commit,
// writes the same to the step summary, and sets the step output `ship` (true or false). A day whose
// commits touch only skipped files (docs, scripts, tests, workflows) ships
// nothing and waits for no click.
//
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, HEAD_SHA. Optional:
// GITHUB_OUTPUT, GITHUB_STEP_SUMMARY (set by Actions), WORKFLOW_FILE (the
// deploy workflow whose skip list is read; default the one in the checkout).
//
// Node 22, built-ins only. The parts that decide are pure and exported so the
// tests call them with fixtures and no network.

import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { WORKFLOW, judge, readList } from "../deploy-skip/check.mjs";

export const ENVIRONMENT = "cloudflare-production";
// GitHub's compare answer lists at most 300 files; a list this long may be cut.
export const FILE_CAP = 300;

/** OPS refs named in the first line of each commit message, deduplicated, sorted by number. */
export function parseRefs(messages) {
  const nums = new Set();
  for (const m of messages) {
    const first = String(m ?? "").split("\n")[0];
    for (const hit of first.matchAll(/\bOPS-(\d+)\b/g)) nums.add(Number(hit[1]));
  }
  return [...nums].sort((a, b) => a - b).map((n) => `OPS-${n}`);
}

/**
 * Does this range deploy? True when any changed file deploys under the skip
 * list (mode "min": the reading that skips the most, as a push is judged), or
 * when the file list may be cut. An empty range deploys nothing.
 */
export function decideShip(patterns, files, commitCount) {
  if (commitCount === 0) return { ship: false, why: "no commits since the last production deploy" };
  if (files.length >= FILE_CAP) return { ship: true, why: `the file list holds ${files.length} files and may be cut` };
  const j = judge(patterns, files);
  if (j.deploy) return { ship: true, why: `${j.first} deploys` };
  return { ship: false, why: "only skipped files changed (docs, scripts, tests, workflows)" };
}

// The two jobs that ship the app to production. An allowlist, not a denylist:
// a workflow added to the environment later is not counted until it is added
// here on purpose (OPS-784).
export const APP_DEPLOYS = [
  { path: ".github/workflows/cloudflare-release.yml", job: "production / deploy" },
  { path: ".github/workflows/cloudflare-deploy.yml", job: "production-by-hand / deploy" },
];

/** True only for the two (workflow path, job name) pairs of APP_DEPLOYS, by exact match. */
export function isAppDeploy({ path, job }) {
  return APP_DEPLOYS.some((a) => a.path === path && a.job === job);
}

/** The run and job ids in a deployment status's log_url, or null when it names no job. */
export function runJobFrom(logUrl) {
  const m = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(String(logUrl ?? ""));
  return m ? { run: m[1], job: m[2] } : null;
}

/**
 * The commit that is live: the newest deployment whose newest status is
 * success and that an app deploy made. `deployments` is newest first, as the
 * API returns it. `inspect(id)` returns { state, path, job, run } for that
 * deployment's newest status ("" for what is unknown). A success that is not an
 * app deploy is passed over and kept in `passed`. Returns
 * { sha, id, path, job, run, passed }, or { sha: null, passed } when no app
 * deploy succeeded.
 */
export async function pickBase(deployments, inspect) {
  const passed = [];
  for (const d of deployments) {
    const i = await inspect(d.id);
    if (i.state !== "success") continue;
    const at = { path: i.path ?? "", job: i.job ?? "", run: i.run ?? "" };
    if (isAppDeploy(at)) return { sha: d.sha, id: d.id, ...at, passed };
    passed.push({ id: d.id, sha: d.sha, ...at });
  }
  return { sha: null, passed };
}

/** The `live:` line and the `passed over:` lines a run prints after the summary line. */
export function baseLines(pick) {
  const lines = [];
  if (pick.sha) lines.push(`live: ${pick.sha.slice(0, 7)} from deployment ${pick.id}, run ${pick.run} (${pick.path}, ${pick.job})`);
  for (const p of pick.passed) {
    lines.push(`passed over: deployment ${p.id} ${String(p.sha).slice(0, 7)}, run ${p.run || "unknown"} (${p.path || "unknown"}, ${p.job || "unknown"}): not an app deploy`);
  }
  return lines;
}

/** The line a run prints and the test of the plan reads. */
export function summaryLine({ count, base, head, ship, refs }) {
  const list = refs.length ? refs.join(", ") : "none";
  const where = base ? `since ${base.slice(0, 7)} to ${head.slice(0, 7)}` : `to ${head.slice(0, 7)}, no earlier production deploy found`;
  return `release: ${count} commits ${where}, deploys ${ship ? "yes" : "no"}: ${list}`;
}

// ------------------------------------------------------------------ GitHub

function api(token) {
  return async (path) => {
    const res = await fetch(`https://api.github.com${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "mmg-release-list",
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${path.split("?")[0]}`);
    return res.json();
  };
}

/** Commits and files from base to head, over every page of the compare answer. */
async function compare(get, repo, base, head) {
  const commits = new Map();
  const files = new Map();
  let status = "";
  let total = 0;
  for (let page = 1; page <= 10; page++) {
    const r = await get(`/repos/${repo}/compare/${base}...${head}?per_page=100&page=${page}`);
    status = r.status;
    total = r.total_commits ?? total;
    for (const c of r.commits ?? []) commits.set(c.sha, c);
    for (const f of r.files ?? []) files.set(f.filename, f);
    if ((r.commits?.length ?? 0) < 100 && (r.files?.length ?? 0) < 100) break;
  }
  return { status, total, commits: [...commits.values()], files: [...files.keys()] };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const head = process.env.HEAD_SHA;
  if (!token || !repo || !head) {
    console.error("GITHUB_TOKEN, GITHUB_REPOSITORY and HEAD_SHA are required");
    return 1;
  }
  const patterns = readList(readFileSync(process.env.WORKFLOW_FILE || WORKFLOW, "utf8"));
  const get = api(token);

  const deployments = await get(`/repos/${repo}/deployments?environment=${ENVIRONMENT}&per_page=30`);
  // For a success, the status's log_url names the run and job that made the
  // deployment; the job's name and the run's workflow path tell an app deploy
  // from Monitor deploy or Staging copy, which share the environment.
  const pick = await pickBase(deployments, async (id) => {
    const s = await get(`/repos/${repo}/deployments/${id}/statuses?per_page=1`);
    const state = s[0]?.state ?? "";
    if (state !== "success") return { state };
    const ids = runJobFrom(s[0]?.log_url);
    if (!ids) return { state, path: "", job: "", run: "" };
    const [j, r] = await Promise.all([get(`/repos/${repo}/actions/jobs/${ids.job}`), get(`/repos/${repo}/actions/runs/${ids.run}`)]);
    return { state, path: String(r.path ?? "").split("@")[0], job: j.name ?? "", run: ids.run };
  });
  const base = pick.sha;

  let line;
  let ship;
  const detail = baseLines(pick);
  if (!base) {
    // Nothing to compare with: say so and let the click decide.
    ship = true;
    line = summaryLine({ count: 0, base: null, head, ship, refs: [] });
  } else if (base === head) {
    ship = false;
    line = summaryLine({ count: 0, base, head, ship, refs: [] });
  } else {
    const c = await compare(get, repo, base, head);
    const count = c.total || c.commits.length;
    const messages = c.commits.map((x) => x.commit.message);
    const refs = parseRefs(messages);
    if (c.status === "diverged" || c.status === "behind") {
      ship = true; // head is not ahead of what is live: do not guess, ship waits for a human look
    } else {
      ship = decideShip(patterns, c.files, count).ship;
    }
    line = summaryLine({ count, base, head, ship, refs });
    if (c.status === "diverged" || c.status === "behind") detail.push(`note: head is ${c.status} relative to the live commit; the click decides`);
    for (const x of c.commits) detail.push(`  ${x.sha.slice(0, 7)} ${x.commit.message.split("\n")[0]}`);
  }

  const out = [line, ...detail].join("\n");
  console.log(out);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Release list\n\n\`\`\`\n${out}\n\`\`\`\n`);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ship=${ship}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`release list failed: ${e.message}`);
      process.exit(1);
    },
  );
}
