// node --test scripts/deploy/release-list.test.mjs
// OPS-729: the daily release list. Fixtures only, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { WORKFLOW, readList } from "../deploy-skip/check.mjs";
import { APP_DEPLOYS, FILE_CAP, baseLines, decideShip, isAppDeploy, parseRefs, pickBase, runJobFrom, summaryLine } from "./release-list.mjs";

const patterns = readList(readFileSync(WORKFLOW, "utf8"));

test("a range that only touches docs, scripts, tests and workflows deploys nothing", () => {
  const r = decideShip(patterns, ["docs/a.md", "scripts/health/probe.mjs", ".github/workflows/health-monitor.yml", "src/lib/a.test.ts"], 4);
  assert.equal(r.ship, false);
});

test("a range with a file under src deploys", () => {
  const r = decideShip(patterns, ["docs/a.md", "src/lib/a.ts"], 2);
  assert.equal(r.ship, true);
  assert.match(r.why, /src\/lib\/a\.ts/);
});

test("a change to the deploy workflow itself deploys", () => {
  assert.equal(decideShip(patterns, [".github/workflows/cloudflare-deploy.yml"], 1).ship, true);
});

test("the release tooling itself ships nothing to the Worker", () => {
  const r = decideShip(patterns, ["scripts/deploy/release-list.mjs", "scripts/deploy/release-list.test.mjs", ".github/workflows/cloudflare-release.yml"], 3);
  assert.equal(r.ship, false);
});

test("an empty range has 0 commits and deploys nothing, even with a file listed", () => {
  assert.equal(decideShip(patterns, [], 0).ship, false);
  assert.equal(decideShip(patterns, ["src/a.ts"], 0).ship, false);
});

test("a file list that may be cut deploys", () => {
  const files = Array.from({ length: FILE_CAP }, (_, i) => `docs/f${i}.md`);
  assert.equal(decideShip(patterns, files, 5).ship, true);
  assert.equal(decideShip(patterns, files.slice(1), 5).ship, false);
});

test("OPS refs are read from first lines, deduplicated and sorted by number", () => {
  const msgs = [
    "OPS-123: MMG Law: one thing (#300)",
    "Fix a thing (OPS-45)",
    "OPS-123: again",
    "OPS-9: first line only\n\nBody mentions OPS-777 which is not counted",
    "no ref here",
    undefined,
  ];
  assert.deepEqual(parseRefs(msgs), ["OPS-9", "OPS-45", "OPS-123"]);
  assert.deepEqual(parseRefs([]), []);
  assert.deepEqual(parseRefs(["SOPS-5 and OPS-12x"]), []);
});

const REL = { path: ".github/workflows/cloudflare-release.yml", job: "production / deploy" };
const HAND = { path: ".github/workflows/cloudflare-deploy.yml", job: "production-by-hand / deploy" };
const MONITOR = { path: ".github/workflows/monitor-deploy.yml", job: "deploy" };
// inspect(id) answers from a table of fixtures and records what was asked.
const inspector = (table, asked = []) => async (id) => {
  asked.push(id);
  return table[id] ?? { state: "" };
};

test("the live commit is the newest app deploy that succeeded; a waiting newer one is passed over", async () => {
  const deployments = [
    { id: 3, sha: "cdacda7" }, // waits for the click
    { id: 2, sha: "bbbbbbb" }, // failed
    { id: 1, sha: "1214b73" }, // success
    { id: 0, sha: "0000000" }, // older success, never reached
  ];
  const asked = [];
  const pick = await pickBase(
    deployments,
    inspector(
      {
        3: { state: "waiting" },
        2: { state: "failure" },
        1: { state: "success", ...REL, run: "10" },
        0: { state: "success", ...REL, run: "9" },
      },
      asked,
    ),
  );
  assert.equal(pick.sha, "1214b73");
  assert.equal(pick.id, 1);
  assert.equal(pick.run, "10");
  assert.deepEqual(pick.passed, [], "a waiting or failed deployment is not listed as passed over");
  assert.deepEqual(asked, [3, 2, 1], "stops at the first app deploy");
});

test("no successful deployment gives no base, and a deployment without a status is not live", async () => {
  assert.equal((await pickBase([], inspector({}))).sha, null);
  assert.equal((await pickBase([{ id: 1, sha: "aaaaaaa" }], inspector({}))).sha, null);
});

test("OPS-784 (a): today's case, Monitor deploy after the last app deploy, picks the app deploy", async () => {
  const deployments = [
    { id: 8764806938, sha: "b8efab0" },
    { id: 8762603019, sha: "a322e41" },
    { id: 8732710130, sha: "730b2bd" },
  ];
  const pick = await pickBase(
    deployments,
    inspector({
      8764806938: { state: "success", ...MONITOR, run: "51111700610" },
      8762603019: { state: "success", ...REL, run: "51092349700" },
      8732710130: { state: "success", ...REL, run: "51000000000" },
    }),
  );
  assert.equal(pick.sha, "a322e41");
  assert.equal(pick.id, 8762603019);
  assert.equal(pick.run, "51092349700");
  assert.equal(pick.passed.length, 1);
  assert.equal(pick.passed[0].id, 8764806938);
  assert.equal(pick.passed[0].path, MONITOR.path);
});

test("OPS-784 (b): a newer success of Cloudflare deploy by hand, production-by-hand / deploy, is the base", async () => {
  const pick = await pickBase(
    [
      { id: 5, sha: "b8efab0" },
      { id: 4, sha: "a322e41" },
    ],
    inspector({ 5: { state: "success", ...HAND, run: "51392260999" }, 4: { state: "success", ...REL, run: "51092349700" } }),
  );
  assert.equal(pick.sha, "b8efab0");
  assert.deepEqual(pick.passed, []);
});

test("OPS-784 (c): the front-only job and the rehearsal of Cloudflare deploy are passed over", async () => {
  const pick = await pickBase(
    [
      { id: 7, sha: "ccccccc" },
      { id: 6, sha: "bbbbbbb" },
      { id: 5, sha: "aaaaaaa" },
    ],
    inspector({
      7: { state: "success", path: HAND.path, job: "front-production / deploy", run: "3" },
      6: { state: "success", path: HAND.path, job: "production / deploy", run: "2" },
      5: { state: "success", ...REL, run: "1" },
    }),
  );
  assert.equal(pick.sha, "aaaaaaa");
  assert.deepEqual(pick.passed.map((p) => p.id), [7, 6]);
});

test("OPS-784 (d): a Staging copy success is passed over", async () => {
  const pick = await pickBase(
    [
      { id: 2, sha: "bbbbbbb" },
      { id: 1, sha: "aaaaaaa" },
    ],
    inspector({
      2: { state: "success", path: ".github/workflows/staging-copy.yml", job: "production", run: "8" },
      1: { state: "success", ...REL, run: "7" },
    }),
  );
  assert.equal(pick.sha, "aaaaaaa");
  assert.equal(pick.passed[0].path, ".github/workflows/staging-copy.yml");
});

test("OPS-784 (e): a success with no path and job is passed over, and with no app deploy the sha is null", async () => {
  const pick = await pickBase(
    [
      { id: 2, sha: "bbbbbbb" },
      { id: 1, sha: "aaaaaaa" },
    ],
    inspector({ 2: { state: "success", path: "", job: "", run: "" }, 1: { state: "success", ...MONITOR, run: "4" } }),
  );
  assert.equal(pick.sha, null);
  assert.deepEqual(pick.passed.map((p) => p.id), [2, 1]);
});

test("OPS-784: only the two app jobs count, matched exactly", () => {
  assert.equal(APP_DEPLOYS.length, 2);
  assert.equal(isAppDeploy(REL), true);
  assert.equal(isAppDeploy(HAND), true);
  assert.equal(isAppDeploy(MONITOR), false);
  assert.equal(isAppDeploy({ path: REL.path, job: HAND.job }), false, "the path and the job must belong together");
  assert.equal(isAppDeploy({ path: REL.path, job: "production / deploy " }), false);
  assert.equal(isAppDeploy({ path: "", job: "" }), false);
  assert.equal(isAppDeploy({}), false);
});

test("OPS-784 (f): the run and job come from a status log_url", () => {
  assert.deepEqual(runJobFrom("https://github.com/AlwayzLegit/mmg-law-firm/actions/runs/51111700610/job/157833460386"), {
    run: "51111700610",
    job: "157833460386",
  });
  assert.equal(runJobFrom("https://github.com/AlwayzLegit/mmg-law-firm/actions/runs/51111700610"), null);
  assert.equal(runJobFrom(""), null);
  assert.equal(runJobFrom(undefined), null);
});

test("OPS-784: the live and passed over lines name the run, the workflow and the job", async () => {
  const pick = await pickBase(
    [
      { id: 8764806938, sha: "b8efab0f00" },
      { id: 8762603019, sha: "a322e41abc" },
    ],
    inspector({
      8764806938: { state: "success", ...MONITOR, run: "51111700610" },
      8762603019: { state: "success", ...REL, run: "51092349700" },
    }),
  );
  assert.deepEqual(baseLines(pick), [
    "live: a322e41 from deployment 8762603019, run 51092349700 (.github/workflows/cloudflare-release.yml, production / deploy)",
    "passed over: deployment 8764806938 b8efab0, run 51111700610 (.github/workflows/monitor-deploy.yml, deploy): not an app deploy",
  ]);
  assert.deepEqual(baseLines({ sha: null, passed: [{ id: 1, sha: "aaaaaaa", path: "", job: "", run: "" }] }), [
    "passed over: deployment 1 aaaaaaa, run unknown (unknown, unknown): not an app deploy",
  ]);
  assert.deepEqual(baseLines({ sha: null, passed: [] }), []);
});

test("the summary line has the shape the proof reads", () => {
  assert.equal(
    summaryLine({ count: 3, base: "1214b73aaaa", head: "cdacda7bbbb", ship: true, refs: ["OPS-693", "OPS-728"] }),
    "release: 3 commits since 1214b73 to cdacda7, deploys yes: OPS-693, OPS-728",
  );
  assert.equal(
    summaryLine({ count: 0, base: "cdacda7bbbb", head: "cdacda7bbbb", ship: false, refs: [] }),
    "release: 0 commits since cdacda7 to cdacda7, deploys no: none",
  );
  assert.match(summaryLine({ count: 0, base: null, head: "cdacda7bbbb", ship: true, refs: [] }), /no earlier production deploy found/);
});

// The release workflow is read as text, like scripts/deploy-skip/pipeline.test.mjs
// reads the deploy workflow. No YAML parser: Node built-ins only.
const release = readFileSync(".github/workflows/cloudflare-release.yml", "utf8");
const deploy = readFileSync(WORKFLOW, "utf8");
const code = (t) => t.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
function job(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === `  ${name}:`);
  assert.ok(start >= 0, `job ${name} not found`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

test("the release runs daily at 15:05 UTC and by hand, a hand run is a dry run unless unchecked", () => {
  assert.match(release, /^ {4}- cron: "5 15 \* \* \*"/m);
  assert.match(release, /^ {2}workflow_dispatch:/m);
  assert.match(release, /dry_run:\n(?: {8}.*\n)*? {8}default: true/);
});

test("the list job has no environment and no deploy; only a real run cancels older waiting runs", () => {
  const l = code(job(release, "list"));
  assert.doesNotMatch(l, /environment:|secrets:|uses: \.\/|wrangler|deploy-target/);
  const cancel = l.slice(l.indexOf("- name: Cancel older waiting runs"));
  assert.match(cancel, /if: \$\{\{ github\.event_name == 'schedule' \|\| inputs\.dry_run == false \}\}/);
  assert.match(cancel, /\.event == "push"/, "a run started by hand (the urgent path) is never cancelled");
});

test("staging and production of the release are skipped on a dry run, and production needs staging", () => {
  const s = code(job(release, "staging"));
  assert.match(s, /^ {4}needs: list$/m);
  assert.match(s, /needs\.list\.outputs\.ship == 'true'/);
  assert.match(s, /github\.ref == 'refs\/heads\/main'/);
  assert.match(s, /inputs\.dry_run == false/);
  assert.match(s, /target: staging/);
  assert.doesNotMatch(s, /cron_enabled/);
  const p = code(job(release, "production"));
  assert.match(p, /^ {4}needs: staging$/m);
  assert.match(p, /target: production/);
  assert.match(p, /cron_enabled: true/);
  assert.doesNotMatch(code(release), /always\(\)|!cancelled\(\)|failure\(\)/);
});

test("a push to main no longer reaches production, and its group is not the old pipeline group", () => {
  const p = code(job(deploy, "production"));
  assert.match(p, /^ {4}if: inputs\.target == 'rehearse-gate'$/m);
  assert.doesNotMatch(p, /github\.event_name == 'push'/);
  assert.match(deploy, /cloudflare-deploy-\$\{\{ github\.event_name == 'push' && 'push-staging' \|\| inputs\.target \}\}/);
  assert.doesNotMatch(code(deploy), /'pipeline'/);
});
