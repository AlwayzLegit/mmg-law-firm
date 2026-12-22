// Run with: node --test scripts/health/probe.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHECK_NAMES } from "./checks.mjs";
import {
  CheckFailed,
  ERRORS_QUIET_UNTIL,
  FALLBACK_MARKER,
  FALLBACK_QUIET_UNTIL,
  FORM_MARKERS,
  HELD_QUIET_UNTIL,
  MAX_ERRORS_3H,
  PATH_TEST_EXPECTED_BY,
  PATH_TEST_MAX_AGE_MS,
  PATH_TEST_QUIET_MS,
  PRODUCTION_URL,
  USER_AGENT,
  checkErrors,
  checkHeld,
  checkPathTest,
  makeGet,
  applyEnv,
  parseArgs,
  probe,
  runChecks,
} from "./probe.mjs";

const FORM = FORM_MARKERS.join(" ");
const SCRIPT = "/_next/static/chunks/abc.js";

function goodRoutes() {
  return {
    "/": { text: "<title>MMG Law Firm</title>" },
    "/contact": { text: `<html>${FORM}<script src="${SCRIPT}"></script></html>` },
    "/contact?_rsc=health": { text: `<html>${FORM}</html>` },
    [SCRIPT]: { text: "console.log(1)" },
    "/practice-areas/car-accidents": { text: "<h1>California Car Accident Lawyer</h1>" },
  };
}

function stub(routes) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, method: init.method, ua: init.headers["User-Agent"] });
    const path = url.replace(PRODUCTION_URL, "");
    const r = routes[path];
    if (!r) return new Response("not found", { status: 404 });
    return new Response(r.text, { status: r.status ?? 200 });
  };
  return { sent, get: makeGet(PRODUCTION_URL, fetchImpl) };
}

async function failureOf(routes) {
  const { get } = stub(routes);
  try {
    await runChecks(get);
  } catch (e) {
    assert.ok(e instanceof CheckFailed, "a CheckFailed, not a crash");
    return e.message;
  }
  assert.fail("expected the probe to fail");
}

test("the good path passes, prints the proof lines and sends only GET", async () => {
  const { get, sent } = stub(goodRoutes());
  const lines = await runChecks(get);
  assert.ok(lines.includes("contact: form present (stored page)"));
  assert.ok(lines.includes("contact: form present (app Worker)"));
  assert.ok(lines.includes("contact: page script loads"));
  assert.equal(lines.at(-1), "health: OK");
  assert.ok(sent.every((s) => s.method === "GET"));
  assert.ok(sent.every((s) => s.ua === USER_AGENT));
  assert.ok(sent.every((s) => !s.url.includes("/api/leads")), "never touches the lead endpoint");
});

test("OPS-764: runChecks with a timings array and a fake clock fills six entries and prints the same lines", async () => {
  const routes = { ...goodRoutes(), "/api/health": { text: JSON.stringify({ ok: true, status: "healthy" }) } };
  const plain = await runChecks(stub(routes).get, { withHealth: true, pathTest: false });
  let t = 0;
  const timings = [];
  const timed = await runChecks(stub(routes).get, { withHealth: true, pathTest: false, timings, clock: () => (t += 7) });
  assert.deepEqual(timed, plain);
  assert.deepEqual(timings.map((x) => x.check), CHECK_NAMES);
  assert.ok(timings.every((x) => x.ms === 7));
  // Without the array nothing is recorded and nothing throws.
  await runChecks(stub(routes).get, { withHealth: true, pathTest: false, clock: () => 1 });
});

test("OPS-764: a request that fails is still timed", async () => {
  const routes = goodRoutes();
  routes["/practice-areas/car-accidents"] = { text: "oops", status: 500 };
  const timings = [];
  await assert.rejects(() => runChecks(stub(routes).get, { timings, clock: () => 0 }), CheckFailed);
  assert.deepEqual(timings.map((x) => x.check), ["home", "contact stored", "contact app Worker", "contact script", "practice area"]);
});

test("a 404 fails", async () => {
  const r = goodRoutes();
  delete r["/"];
  assert.match(await failureOf(r), /^\/: status 404/);
});

test("a contact page without the form fails, naming the missing marker", async () => {
  for (const marker of FORM_MARKERS) {
    const r = goodRoutes();
    r["/contact"] = { text: `${FORM.replace(marker, "")}<script src="${SCRIPT}"></script>` };
    assert.match(await failureOf(r), new RegExp(`/contact: .*missing`), marker);
  }
});

test("the app Worker rendering without the form fails while the stored page passes", async () => {
  const r = goodRoutes();
  r["/contact?_rsc=health"] = { text: "<html>Internal error</html>" };
  assert.match(await failureOf(r), /\/contact\?_rsc=health/);
});

test("a script file that answers 404 fails", async () => {
  const r = goodRoutes();
  delete r[SCRIPT];
  assert.match(await failureOf(r), /status 404/);
});

test("a contact page that names no script fails", async () => {
  const r = goodRoutes();
  r["/contact"] = { text: FORM };
  assert.match(await failureOf(r), /names no script/);
});

test("a practice page without its heading fails", async () => {
  const r = goodRoutes();
  r["/practice-areas/car-accidents"] = { text: "<h1>Page</h1>" };
  assert.match(await failureOf(r), /Car Accident is missing/);
});

test("a site that does not exist fails, as the self-test needs", async () => {
  const { get } = stub({});
  await assert.rejects(() => runChecks(get), CheckFailed);
});

test("probe returns 0 or 1 and waits between attempts", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  assert.equal(await probe({ attempts: 2, wait: 30 }, stub(goodRoutes()).get, sleep), 0);
  assert.deepEqual(waits, []);
  assert.equal(await probe({ attempts: 2, wait: 30 }, stub({}).get, sleep), 1);
  assert.deepEqual(waits, [30_000]);
});

test("a failure on the first attempt that clears on the second passes", async () => {
  const good = stub(goodRoutes()).get;
  let calls = 0;
  const flaky = async (path) => (path === "/" && calls++ === 0 ? { status: 503, text: "" } : good(path));
  assert.equal(await probe({ attempts: 2, wait: 0 }, flaky, async () => {}), 0);
});

test("parseArgs has the documented defaults and rejects unknown flags", () => {
  assert.deepEqual(parseArgs([]), { base: PRODUCTION_URL, attempts: 2, wait: 30 });
  assert.equal(parseArgs(["--base", "https://x.test", "--attempts", "1"]).attempts, 1);
  assert.throws(() => parseArgs(["--bogus", "1"]));
});

// OPS-27: the database check behind --with-health.
const HEALTHY = JSON.stringify({ ok: true, status: "healthy", env: "production", failing: [], timestamp: "2026-11-14T19:00:00.000Z" });
const UNHEALTHY = JSON.stringify({ ok: false, status: "unhealthy", env: "production", failing: ["database"], timestamp: "2026-11-14T19:00:00.000Z" });

async function withHealth(extra) {
  const { get } = stub({ ...goodRoutes(), ...extra });
  const logged = [];
  try {
    const lines = await runChecks(get, { withHealth: true, log: (l) => logged.push(l) });
    return { lines, logged };
  } catch (e) {
    assert.ok(e instanceof CheckFailed, "a CheckFailed, not a crash");
    return { error: e.message, logged };
  }
}

test("with --with-health a healthy database prints database: ok", async () => {
  const r = await withHealth({ "/api/health": { text: HEALTHY } });
  assert.ok(r.lines.includes("database: ok"));
  assert.equal(r.lines.at(-1), "health: OK");
});

test("without the flag /api/health is not requested", async () => {
  const { get, sent } = stub(goodRoutes());
  await runChecks(get);
  assert.ok(sent.every((s) => !s.url.includes("/api/health")));
});

test("a 404 on /api/health is a warning that does not fail the run", async () => {
  const r = await withHealth({});
  assert.ok(r.lines.includes("database: not deployed yet"));
  assert.ok(r.logged.some((l) => l.startsWith("::warning::")));
  assert.equal(r.lines.at(-1), "health: OK");
});

test("a 503 or an unhealthy body fails, naming only the failing check", async () => {
  const r = await withHealth({ "/api/health": { status: 503, text: UNHEALTHY } });
  assert.match(r.error, /^\/api\/health: status 503 \(failing: database\)/);
  const r2 = await withHealth({ "/api/health": { status: 200, text: UNHEALTHY } });
  assert.match(r2.error, /^\/api\/health: status 200/);
});

test("a failing database names its class in the failure text (OPS-348)", async () => {
  const withClass = (c) => JSON.stringify({ ok: false, status: "unhealthy", env: "production", failing: ["database"], databaseFailure: c, timestamp: "2026-11-27T19:00:00.000Z" });
  for (const c of ["timeout", "http 402", "pg 57", "no row", "not configured"]) {
    const r = await withHealth({ "/api/health": { status: 503, text: withClass(c) } });
    assert.equal(r.error, `/api/health: status 503 (failing: database, class: ${c})`);
  }
  // Only the plain alphabet and 30 characters get through: nothing that could carry a workflow command.
  for (const bad of ["::error::x", "a".repeat(31), "x\ny", 5, null]) {
    const r = await withHealth({ "/api/health": { status: 503, text: withClass(bad) } });
    assert.equal(r.error, "/api/health: status 503 (failing: database)");
  }
});

test("a 200 that is not the health body fails", async () => {
  const r = await withHealth({ "/api/health": { text: "<html>Welcome</html>" } });
  assert.match(r.error, /^\/api\/health: status 200/);
});

test("the probe stays GET only with the health check on", async () => {
  const { get, sent } = stub({ ...goodRoutes(), "/api/health": { text: HEALTHY } });
  await runChecks(get, { withHealth: true });
  assert.ok(sent.every((s) => s.method === "GET"));
});

test("parseArgs takes --with-health as a flag with no value", () => {
  assert.equal(parseArgs(["--with-health"]).withHealth, true);
  const o = parseArgs(["--base", "https://x.test", "--with-health", "--attempts", "1"]);
  assert.deepEqual([o.base, o.attempts, o.withHealth], ["https://x.test", 1, true]);
  assert.equal(parseArgs([]).withHealth, undefined);
});


// OPS-44: the contact page must not show the verification fallback in place of
// the Turnstile widget. Quiet (a warning) until FALLBACK_QUIET_UNTIL, then a failure.
const BEFORE = Date.parse(FALLBACK_QUIET_UNTIL) - 60_000;
const AFTER = Date.parse(FALLBACK_QUIET_UNTIL) + 60_000;
const NOTICE = `Our ${FALLBACK_MARKER}, so this form can't be submitted right now.`;

async function withFallback(routes, now) {
  const { get } = stub({ ...goodRoutes(), ...routes });
  const logged = [];
  try {
    const lines = await runChecks(get, { now, log: (l) => logged.push(l) });
    return { lines, logged };
  } catch (e) {
    assert.ok(e instanceof CheckFailed, "a CheckFailed, not a crash");
    return { error: e.message, logged };
  }
}

test("a clean page prints both no-fallback lines, after the form lines", async () => {
  const { get } = stub(goodRoutes());
  const lines = await runChecks(get);
  const at = (l) => lines.indexOf(l);
  assert.ok(at("contact: no fallback (stored page)") > at("contact: form present (stored page)"));
  assert.ok(at("contact: no fallback (app Worker)") > at("contact: form present (app Worker)"));
  assert.equal(lines.at(-1), "health: OK");
});

test("after the quiet date the fallback in the stored page fails and names /contact", async () => {
  const r = await withFallback({ "/contact": { text: `<html>${FORM}${NOTICE}<script src="${SCRIPT}"></script></html>` } }, AFTER);
  assert.match(r.error, /^\/contact: the verification fallback is shown/);
  assert.match(r.error, /NEXT_PUBLIC_TURNSTILE_SITE_KEY/);
});

test("after the quiet date the fallback in the fresh page fails and names the fresh path", async () => {
  const r = await withFallback({ "/contact?_rsc=health": { text: `<html>${FORM}${NOTICE}</html>` } }, AFTER);
  assert.match(r.error, /^\/contact\?_rsc=health: the verification fallback is shown/);
});

test("before the quiet date the fallback is a quiet warning and the run stays green", async () => {
  const r = await withFallback({ "/contact": { text: `<html>${FORM}${NOTICE}<script src="${SCRIPT}"></script></html>` } }, BEFORE);
  assert.equal(r.error, undefined);
  assert.ok(r.logged.includes("::warning::health monitor (quiet): /contact shows the verification fallback"));
  assert.equal(r.lines.at(-1), "health: OK");
});

test("the fallback check sends only GET and never touches the lead endpoint", async () => {
  const { get, sent } = stub(goodRoutes());
  await runChecks(get, { now: AFTER });
  assert.ok(sent.every((s) => s.method === "GET"));
  assert.ok(sent.every((s) => !s.url.includes("/api/leads")));
});

test("the fallback marker has no apostrophe or markup that HTML escaping could change", () => {
  assert.match(FALLBACK_MARKER, /^[A-Za-z ]+$/);
});

test("the quiet date is a valid time", () => {
  assert.ok(Number.isFinite(Date.parse(FALLBACK_QUIET_UNTIL)));
});

test("the notice in turnstile.tsx still holds the marker the probe looks for", () => {
  const src = readFileSync(new URL("../../src/components/marketing/turnstile.tsx", import.meta.url), "utf8");
  assert.ok(src.includes(FALLBACK_MARKER));
});


// OPS-21: the server error counts in /api/health. The run fails at the limit
// (10 in 3 hours by default), after a quiet start. No numbers is a warning.
const healthBody = (errors24h, errors3h) =>
  JSON.stringify({ ok: true, status: "healthy", env: "production", failing: [], timestamp: "2026-11-18T19:00:00.000Z", errors24h, errors3h });
const E_BEFORE = Date.parse(ERRORS_QUIET_UNTIL) - 60_000;
const E_AFTER = Date.parse(ERRORS_QUIET_UNTIL) + 60_000;

async function withErrors(body, { now = E_AFTER, maxErrors3h } = {}) {
  const { get } = stub({ ...goodRoutes(), "/api/health": { text: body } });
  const logged = [];
  try {
    const lines = await runChecks(get, { withHealth: true, now, maxErrors3h, log: (l) => logged.push(l) });
    return { lines, logged };
  } catch (e) {
    assert.ok(e instanceof CheckFailed, "a CheckFailed, not a crash");
    return { error: e.message, logged };
  }
}

test("9 errors in 3 hours passes and prints both numbers, after the database line", async () => {
  const r = await withErrors(healthBody(31, 9));
  assert.equal(r.error, undefined);
  assert.ok(r.lines.includes("errors: 9 in 3h, 31 in 24h"));
  assert.ok(r.lines.indexOf("errors: 9 in 3h, 31 in 24h") > r.lines.indexOf("database: ok"));
  assert.equal(r.lines.at(-1), "health: OK");
});

test("10 errors in 3 hours fails with the fixed message, after the quiet time", async () => {
  const r = await withErrors(healthBody(40, 10));
  assert.match(r.error, /^\/api\/health errors: 10 server errors in the last 3 hours/);
  assert.equal(MAX_ERRORS_3H, 10);
});

test("0 errors passes", async () => {
  const r = await withErrors(healthBody(0, 0));
  assert.ok(r.lines.includes("errors: 0 in 3h, 0 in 24h"));
});

test("no numbers yet (null or missing) is a warning that does not fail the run", async () => {
  for (const body of [healthBody(null, null), HEALTHY]) {
    const r = await withErrors(body);
    assert.equal(r.error, undefined);
    assert.ok(r.lines.includes("errors: not counted yet (migration 0040)"));
    assert.ok(r.logged.some((l) => l.startsWith("::warning::") && l.includes("migration 0040")));
    assert.equal(r.lines.at(-1), "health: OK");
  }
});

test("a count that is not a whole number counts as no numbers", async () => {
  for (const [a, b] of [["4", "1"], [-1, 0], [1.5, 0], [NaN, 0]]) {
    const r = await withErrors(healthBody(a, b));
    assert.equal(r.error, undefined);
    assert.ok(r.lines.includes("errors: not counted yet (migration 0040)"));
  }
});

test("before the quiet date a count at the limit is a quiet warning and the run stays green", async () => {
  const r = await withErrors(healthBody(40, 25), { now: E_BEFORE });
  assert.equal(r.error, undefined);
  assert.ok(r.logged.includes("::warning::health monitor (quiet): 25 server errors in the last 3 hours"));
  assert.ok(r.lines.includes("errors: 25 in 3h, 40 in 24h (quiet)"));
  assert.equal(r.lines.at(-1), "health: OK");
});

test("--max-errors-3h changes the limit", async () => {
  assert.equal((await withErrors(healthBody(10, 3), { maxErrors3h: 3 })).error?.startsWith("/api/health errors: 3 server errors"), true);
  assert.equal((await withErrors(healthBody(40, 10), { maxErrors3h: 11 })).error, undefined);
  assert.equal(parseArgs(["--max-errors-3h", "5"]).maxErrors3h, 5);
  assert.equal(parseArgs(["--max-errors-3h", "-3"]).maxErrors3h, 1);
  assert.equal(parseArgs(["--max-errors-3h", "0"]).maxErrors3h, MAX_ERRORS_3H);
  assert.equal(parseArgs(["--max-errors-3h", "abc"]).maxErrors3h, MAX_ERRORS_3H);
  assert.equal(parseArgs(["--with-health", "--max-errors-3h", "7", "--attempts", "1"]).maxErrors3h, 7);
  // The documented defaults are unchanged when the flag is not given.
  assert.deepEqual(parseArgs([]), { base: PRODUCTION_URL, attempts: 2, wait: 30 });
});

test("a failing database is reported before the error count and the error count never hides it", async () => {
  const r = await withErrors(JSON.stringify({ ok: false, status: "unhealthy", failing: ["database"], errors24h: 99, errors3h: 99 }));
  assert.match(r.error, /^\/api\/health: status 200/);
});

test("without --with-health the counts are not read", async () => {
  const { get, sent } = stub({ ...goodRoutes(), "/api/health": { text: healthBody(99, 99) } });
  const lines = await runChecks(get, { now: E_AFTER });
  assert.ok(sent.every((s) => !s.url.includes("/api/health")));
  assert.ok(!lines.some((l) => l.startsWith("errors:")));
});

test("checkErrors prints only numbers and fixed words", () => {
  assert.match(checkErrors({ errors24h: 12, errors3h: 4 }), /^errors: 4 in 3h, 12 in 24h$/);
  assert.match(checkErrors({}, {}), /^errors: not counted yet/);
});

test("the errors quiet date is a valid time", () => {
  assert.ok(Number.isFinite(Date.parse(ERRORS_QUIET_UNTIL)));
});

test("a 404 on /api/health still does not read any counts", async () => {
  const r = await withHealth({});
  assert.ok(!r.lines.some((l) => l.startsWith("errors:")));
});

test("applyEnv leaves /api/health out only when PROBE_SKIP_HEALTH is 1 (OPS-398)", () => {
  const opts = parseArgs(["--with-health"]);
  assert.equal(applyEnv(opts, {}).withHealth, true);
  assert.equal(applyEnv(opts, { PROBE_SKIP_HEALTH: "0" }).withHealth, true);
  assert.equal(applyEnv(opts, { PROBE_SKIP_HEALTH: "1" }).withHealth, false);
  assert.equal(applyEnv(parseArgs([]), { PROBE_SKIP_HEALTH: "1" }).withHealth, false);
});

// MMG-L1: held enquiries older than two hours.
const H_AFTER = Date.parse(HELD_QUIET_UNTIL) + 60_000;
const H_BEFORE = Date.parse(HELD_QUIET_UNTIL) - 60_000;
const heldBody = (heldLeads, heldLeadsStale) =>
  JSON.stringify({ ok: true, status: "healthy", env: "production", failing: [], errors24h: 0, errors3h: 0, heldLeads, heldLeadsStale });

test("held enquiries none over 2 hours pass and print the numbers after the error line", async () => {
  const r = await withErrors(heldBody(3, 0), { now: H_AFTER });
  assert.equal(r.error, undefined);
  assert.ok(r.lines.includes("held: 3 waiting, 0 over 2h"));
  assert.ok(r.lines.indexOf("held: 3 waiting, 0 over 2h") > r.lines.indexOf("errors: 0 in 3h, 0 in 24h"));
  assert.equal(r.lines.at(-1), "health: OK");
});

test("a held enquiry over 2 hours fails the run after the quiet date", async () => {
  const r = await withErrors(heldBody(2, 1), { now: H_AFTER });
  assert.match(r.error, /^\/api\/health held: 1 held enquiries are older than 2 hours/);
});

test("before the held quiet date a stale count is a quiet warning", async () => {
  const r = await withErrors(heldBody(2, 2), { now: H_BEFORE });
  assert.equal(r.error, undefined);
  assert.ok(r.logged.includes("::warning::health monitor (quiet): 2 held enquiries are older than 2 hours"));
  assert.ok(r.lines.includes("held: 2 waiting, 2 over 2h (quiet)"));
});

test("no stale number (older app, or R2 not listed) is not a failure", async () => {
  for (const body of [heldBody(null, null), HEALTHY]) {
    const r = await withErrors(body, { now: H_AFTER });
    assert.equal(r.error, undefined);
    assert.ok(r.lines.includes("held: not counted"));
  }
  assert.equal(checkHeld({ heldLeadsStale: "1" }), "held: not counted");
  assert.ok(Number.isFinite(Date.parse(HELD_QUIET_UNTIL)));
});

// OPS-736: the daily lead path test on /api/health (leads.pathTest).
const P_FIRST = Date.parse("2026-12-21T16:41:30.000Z");
const P_AT = "2026-12-22T16:41:30.000Z";
const P_AFTER_QUIET = P_FIRST + PATH_TEST_QUIET_MS + 60_000;
const P_BEFORE_QUIET = P_FIRST + PATH_TEST_QUIET_MS - 60_000;
const pathBody = (over = {}) =>
  JSON.stringify({
    ok: true,
    status: "healthy",
    env: "production",
    failing: [],
    errors24h: 0,
    errors3h: 0,
    heldLeads: 0,
    heldLeadsStale: 0,
    leads: {
      pathTest: {
        at: P_AT,
        firstAt: "2026-12-21T16:41:30.000Z",
        ok: true,
        stages: { pointer: "ok", draft: "ok", email: "ok", alert: "ok" },
        devices: 2,
        ...over,
      },
    },
  });

test("path test: an ok result prints one line after the held line", async () => {
  const r = await withErrors(pathBody(), { now: Date.parse(P_AT) + 3_600_000 });
  assert.equal(r.error, undefined);
  const line = `path test: ok, pointer ok, draft ok, email ok, alert ok, devices 2, at ${P_AT}`;
  assert.ok(r.lines.includes(line));
  assert.ok(r.lines.indexOf(line) > r.lines.indexOf("held: 0 waiting, 0 over 2h"));
  assert.equal(r.lines.at(-1), "health: OK");
});

const P_EARLY = Date.parse(PATH_TEST_EXPECTED_BY) - 60_000;
const P_LATE = Date.parse(PATH_TEST_EXPECTED_BY) + 60_000;

test("path test: no field and no result are not failures while the test is new", () => {
  assert.equal(checkPathTest({ leads: {} }, { now: P_EARLY }), "path test: not deployed yet");
  assert.equal(checkPathTest({}, { now: P_EARLY }), "path test: not deployed yet");
  assert.equal(checkPathTest({ leads: { pathTest: null } }, { now: P_EARLY }), "path test: no result yet");
  assert.equal(checkPathTest({ leads: { pathTest: { at: "x" } } }, { now: P_EARLY }), "path test: not readable");
});

test("path test: a missing or unreadable result fails the run once the expected-by time has passed", () => {
  assert.equal(checkPathTest({ leads: {} }, { now: P_LATE }), "path test: not deployed yet");
  for (const [body, word] of [
    [{ leads: { pathTest: null } }, "no result yet"],
    [{ leads: { pathTest: { at: "x" } } }, "not readable"],
  ]) {
    assert.throws(
      () => checkPathTest(body, { now: P_LATE }),
      (e) => e instanceof CheckFailed && e.message.startsWith(`/api/health path test: ${word}, and none is expected after 2026-12-28`),
    );
  }
});

test("path test: a stage that failed fails the run after the quiet time, naming the stage", () => {
  const body = JSON.parse(pathBody({ ok: false, stages: { pointer: "ok", draft: "failed", email: "ok", alert: "ok" } }));
  assert.throws(
    () => checkPathTest(body, { now: P_AFTER_QUIET }),
    (e) => e instanceof CheckFailed && e.message === "/api/health path test: draft failed",
  );
});

test("path test: no desk device fails the run after the quiet time", () => {
  const body = JSON.parse(pathBody({ ok: false, devices: 0 }));
  assert.throws(
    () => checkPathTest(body, { now: P_AFTER_QUIET }),
    (e) => e instanceof CheckFailed && e.message === "/api/health path test: no desk device",
  );
});

test("path test: before the quiet time a failure is a warning and the run stays green", () => {
  const logged = [];
  const body = JSON.parse(pathBody({ ok: false, stages: { pointer: "ok", draft: "failed", email: "ok", alert: "ok" } }));
  const line = checkPathTest(body, { now: P_BEFORE_QUIET, log: (l) => logged.push(l) });
  assert.match(line, /^path test: not ok, pointer ok, draft failed, email ok, alert ok, devices 2, at .* \(quiet\)$/);
  assert.deepEqual(logged, ["::warning::health monitor (quiet): path test draft failed"]);
});

test("path test: a result older than 26 hours fails the run after the quiet time", () => {
  const body = JSON.parse(pathBody());
  const now = Date.parse(P_AT) + PATH_TEST_MAX_AGE_MS + 60_000;
  assert.throws(
    () => checkPathTest(body, { now }),
    (e) => e instanceof CheckFailed && e.message === `/api/health path test: has not run since ${P_AT}`,
  );
  // and just inside 26 hours it passes
  assert.doesNotThrow(() => checkPathTest(body, { now: Date.parse(P_AT) + PATH_TEST_MAX_AGE_MS - 60_000 }));
});

test("path test: a skipped draft (budget) is not a failure", () => {
  const body = JSON.parse(pathBody({ stages: { pointer: "ok", draft: "skipped", email: "ok", alert: "ok" } }));
  assert.match(checkPathTest(body, { now: Date.parse(P_AT) + 60_000 }), /^path test: ok, pointer ok, draft skipped/);
});

test("path test: the deploy probe leaves it out, the monitor's runChecks reads it (OPS-736)", async () => {
  const bad = pathBody({ ok: false, stages: { pointer: "ok", draft: "failed", email: "ok", alert: "ok" } });
  const now = Date.parse(P_AT) + 3_600_000;
  const quiet = await withErrors(bad, { now: P_FIRST + PATH_TEST_QUIET_MS + 60_000 });
  assert.match(quiet.error, /^\/api\/health path test: draft failed/);
  const { get } = stub({ ...goodRoutes(), "/api/health": { text: bad } });
  const lines = await runChecks(get, { withHealth: true, now, pathTest: false });
  assert.ok(!lines.some((l) => l.startsWith("path test:")));
});
