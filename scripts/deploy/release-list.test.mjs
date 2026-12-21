// node --test scripts/deploy/release-list.test.mjs
// OPS-729: the daily release list. Fixtures only, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { WORKFLOW, readList } from "../deploy-skip/check.mjs";
import { FILE_CAP, decideShip, parseRefs, pickBase, summaryLine } from "./release-list.mjs";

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

test("the live commit is the newest deployment that succeeded; a waiting newer one is passed over", async () => {
  const deployments = [
    { id: 3, sha: "cdacda7" }, // waits for the click
    { id: 2, sha: "bbbbbbb" }, // failed
    { id: 1, sha: "1214b73" }, // success
    { id: 0, sha: "0000000" }, // older success, never reached
  ];
  const state = { 3: "waiting", 2: "failure", 1: "success", 0: "success" };
  const asked = [];
  const base = await pickBase(deployments, async (id) => {
    asked.push(id);
    return state[id] ?? "";
  });
  assert.equal(base, "1214b73");
  assert.deepEqual(asked, [3, 2, 1], "stops at the first success");
});

test("no successful deployment gives no base, and a deployment without a status is not live", async () => {
  assert.equal(await pickBase([], async () => "success"), null);
  assert.equal(await pickBase([{ id: 1, sha: "aaaaaaa" }], async () => ""), null);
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
