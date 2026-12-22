// The health checks of MMG Law (OPS-18, OPS-27, OPS-44), shared by two runners:
// the command line probe (probe.mjs, run by GitHub) and the monitor Worker
// (monitor/, run by Cloudflare every 15 minutes, OPS-59). One list of checks,
// so a check added here reaches both. Black-box and read-only: GET only, no key.
//
// No Node import in this file: the Workers runtime loads it too. A test keeps
// it that way. The reasons for each check are in the header of probe.mjs.

export const PRODUCTION_URL = "https://www.mmg-lawfirm.com";
export const USER_AGENT = "mmg-health-monitor/1";
export const REQUEST_TIMEOUT_MS = 15_000;

// What the lead form puts in the HTML (src/components/v3/v3-lead-form.tsx and
// the contact page). All four must be present.
export const FORM_MARKERS = [
  'id="v3-form"',
  'name="phone"',
  'name="consent_contact"',
  "Request My Free Case Evaluation",
];

// One line of the notice in src/components/marketing/turnstile.tsx. It has no
// apostrophe, so HTML escaping cannot change it. A test keeps both in step.
export const FALLBACK_MARKER = "verification step is temporarily unavailable";

// Tuesday 2026-11-17 00:00 PST. A new alarm records what it would have raised
// for its first 24 hours and raises nothing; the date must stay at least 24
// hours after the merge.
export const FALLBACK_QUIET_UNTIL = "2026-11-17T08:00:00Z";

// OPS-21: /api/health also shows errors24h and errors3h, the server errors (5xx)
// the site gave in about the last 24 and 3 hours, counted by the Worker entry.
// The run fails at this many in 3 hours. The short window on purpose: the probe
// keeps nothing between runs, and a 24 hour count would hold the alarm red for a
// day after a burst that ended. The alarm clears itself 3 hours after the errors stop.
export const MAX_ERRORS_3H = 10;

// A new alarm starts quiet: until this time a count at or above the limit prints
// a warning and the run stays green. Tuesday 2026-11-17 is too early for a merge
// that deploys on Monday and waits for an approval click, so the date is
// Wednesday 2026-11-18 00:00 PST; keep it at least 24 hours after the numbers
// first appear in /api/health.
export const ERRORS_QUIET_UNTIL = "2026-11-18T08:00:00Z";

// MMG-L1: /api/health also shows heldLeadsStale, the number of enquiries the
// front Worker has held for more than two hours. The replay puts a held
// enquiry into leads within minutes once a database answers, so one older than
// two hours means the replay is off or failing, and R2 deletes held enquiries
// after 7 days. Any such enquiry fails the run. A new alarm starts quiet, as
// the two above: until this time it prints a warning and the run stays green.
// Tuesday 2026-12-15 00:00 PST; keep it at least 24 hours after the number
// first appears in /api/health.
export const HELD_QUIET_UNTIL = "2026-12-15T08:00:00Z";

// OPS-736: /api/health leads.pathTest is the newest result of the daily rehearsal of the
// after-response lead path (pointer, draft, email, phone alert), run by the production cron at
// 16:41 UTC. The run fails when the newest result is more than 26 hours old (the cron did not run
// or could not write it) or says a stage did not work. A new alarm starts quiet: for the first 24
// hours after the first test (pathTest.firstAt) it prints a warning and the run stays green.
export const PATH_TEST_MAX_AGE_MS = 26 * 3_600_000;
export const PATH_TEST_QUIET_MS = 24 * 3_600_000;
// An app that shows the field with no result (the first cron did not write one, the marker cannot be
// read, or it is not as written) is not a failure while the test is new, but not for ever: from this
// time on it fails the run like a stale one, so a broken cron or marker store cannot keep the monitor
// green. An app without the field at all (not deployed yet) is never a failure here: the release run
// shows that. Monday 2026-12-28 00:00 PST, a week after the merge can deploy; if production ships later
// than that, raise it in the same change that ships it.
export const PATH_TEST_EXPECTED_BY = "2026-12-28T08:00:00Z";

// OPS-764: the six requests whose time the monitor shows on its status page (/status, field
// timings). Fixed names, never a path from a page. The order is the order of the run.
export const CHECK_NAMES = ["home", "contact stored", "contact app Worker", "contact script", "practice area", "api health"];

export class CheckFailed extends Error {
  constructor(path, reason) {
    super(`${path}: ${String(reason).slice(0, 200)}`);
    this.name = "CheckFailed";
  }
}

// Every request goes through here: one place to see that it is GET only.
export function makeGet(base, fetchImpl = fetch) {
  return async function get(path) {
    let res;
    try {
      res = await fetchImpl(`${base.replace(/\/$/, "")}${path}`, {
        method: "GET",
        headers: { "User-Agent": USER_AGENT },
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      throw new CheckFailed(path, `no answer (${e instanceof Error ? e.name : "error"})`);
    }
    return { status: res.status, text: await res.text() };
  };
}

function expectPage(path, res, needles) {
  if (res.status !== 200) throw new CheckFailed(path, `status ${res.status}`);
  for (const n of needles) {
    if (!res.text.includes(n)) throw new CheckFailed(path, `${n} is missing`);
  }
}

// The verification fallback must not be shown in place of the widget.
function expectNoFallback(path, res, now, log) {
  if (!res.text.includes(FALLBACK_MARKER)) return;
  if (now < Date.parse(FALLBACK_QUIET_UNTIL)) {
    log(`::warning::health monitor (quiet): ${path} shows the verification fallback`);
    return;
  }
  throw new CheckFailed(
    path,
    "the verification fallback is shown in place of the widget (NEXT_PUBLIC_TURNSTILE_SITE_KEY missing from the build?)",
  );
}

const isCount = (n) => typeof n === "number" && Number.isInteger(n) && n >= 0;

// The server error counts in the /api/health body. Returns the line to print.
// No numbers (migration 0040 not applied, or the read failed) is a warning, not
// a failure: the counts never decide whether the database is healthy. A count at
// or above max fails the run, except in the quiet time.
export function checkErrors(body, { max = MAX_ERRORS_3H, now = Date.now(), log = () => {} } = {}) {
  const e3 = body?.errors3h;
  const e24 = body?.errors24h;
  if (!isCount(e3) || !isCount(e24)) {
    log("::warning::/api/health shows no server error counts yet (migration 0040 not applied?)");
    return "errors: not counted yet (migration 0040)";
  }
  if (e3 >= max) {
    if (now < Date.parse(ERRORS_QUIET_UNTIL)) {
      log(`::warning::health monitor (quiet): ${e3} server errors in the last 3 hours`);
      return `errors: ${e3} in 3h, ${e24} in 24h (quiet)`;
    }
    throw new CheckFailed("/api/health errors", `${e3} server errors in the last 3 hours (limit ${max})`);
  }
  return `errors: ${e3} in 3h, ${e24} in 24h`;
}

// Held enquiries older than two hours (MMG-L1). Returns the line to print. No
// number (an app without the field yet, or R2 could not be listed) is not a
// failure; a stale count above 0 fails the run, except in the quiet time.
export function checkHeld(body, { now = Date.now(), log = () => {} } = {}) {
  const stale = body?.heldLeadsStale;
  const held = body?.heldLeads;
  if (!isCount(stale)) return "held: not counted";
  const line = `held: ${isCount(held) ? held : "?"} waiting, ${stale} over 2h`;
  if (stale > 0) {
    if (now < Date.parse(HELD_QUIET_UNTIL)) {
      log(`::warning::health monitor (quiet): ${stale} held enquiries are older than 2 hours`);
      return `${line} (quiet)`;
    }
    throw new CheckFailed("/api/health held", `${stale} held enquiries are older than 2 hours (is the replay running?)`);
  }
  return line;
}

// The daily lead path test (OPS-736). Returns the line to print. No field (an app without it yet)
// and no result (the first cron has not run) are not failures. An old result or a stage that is not
// ok fails the run, except in the quiet time counted from the test's own first run.
export function checkPathTest(body, { now = Date.now(), log = () => {} } = {}) {
  const t = body?.leads?.pathTest;
  const atMs = Date.parse(t?.at);
  const readable = Number.isFinite(atMs) && typeof t?.stages === "object" && t.stages !== null;
  if (t === undefined) return "path test: not deployed yet";
  if (!readable) {
    const word = t === null ? "no result yet" : "not readable";
    if (now < Date.parse(PATH_TEST_EXPECTED_BY)) return `path test: ${word}`;
    throw new CheckFailed("/api/health path test", `${word}, and none is expected after ${PATH_TEST_EXPECTED_BY.slice(0, 10)} (is the cron running, can the marker be read?)`);
  }
  const w = (k) => (typeof t.stages[k] === "string" ? t.stages[k].slice(0, 10) : "?");
  const devices = isCount(t.devices) ? t.devices : "?";
  const line = `path test: ${t.ok === true ? "ok" : "not ok"}, pointer ${w("pointer")}, draft ${w("draft")}, email ${w("email")}, alert ${w("alert")}, devices ${devices}, at ${new Date(atMs).toISOString()}`;

  let problem = null;
  if (now - atMs > PATH_TEST_MAX_AGE_MS) {
    problem = `has not run since ${new Date(atMs).toISOString()}`;
  } else if (t.ok !== true) {
    const bad = ["pointer", "draft", "email", "alert"].filter((k) => t.stages[k] === "failed");
    const parts = [];
    if (bad.length > 0) parts.push(`${bad.join(", ")} failed`);
    if (t.devices === 0) parts.push("no desk device");
    else if (!isCount(t.devices)) parts.push("desk devices not counted");
    problem = parts.length > 0 ? parts.join("; ") : "not ok";
  }
  if (problem === null) return line;

  const firstMs = Date.parse(t.firstAt);
  const quietUntil = (Number.isFinite(firstMs) ? firstMs : atMs) + PATH_TEST_QUIET_MS;
  if (now < quietUntil) {
    log(`::warning::health monitor (quiet): path test ${problem}`);
    return `${line} (quiet)`;
  }
  throw new CheckFailed("/api/health path test", problem);
}

// Runs the checks once. Returns the lines it printed (for tests); throws
// CheckFailed on the first failure.
//
// OPS-764: when a timings array is given, each of the six requests of CHECK_NAMES pushes
// { check, ms } to it, also when the request throws (a timeout is the time worth seeing). Times
// come from clock (Date.now by default; on the Workers runtime it moves on at each I/O, so the
// time across one awaited fetch and its body is a true wall time). No line, no order and no
// failure condition changes.
export async function runChecks(get, { log = () => {}, withHealth = false, now = Date.now(), maxErrors3h = MAX_ERRORS_3H, pathTest = true, timings = null, clock = Date.now } = {}) {
  const lines = [];
  const say = (line) => { lines.push(line); log(line); };
  const timed = async (check, path) => {
    const t0 = clock();
    try {
      return await get(path);
    } finally {
      if (Array.isArray(timings)) timings.push({ check, ms: Math.round(clock() - t0) });
    }
  };

  expectPage("/", await timed("home", "/"), ["MMG"]);
  say("home: ok");

  const contact = await timed("contact stored", "/contact");
  expectPage("/contact", contact, FORM_MARKERS);
  say("contact: form present (stored page)");
  expectNoFallback("/contact", contact, now, log);
  say("contact: no fallback (stored page)");

  const fresh = await timed("contact app Worker", "/contact?_rsc=health");
  expectPage("/contact?_rsc=health", fresh, FORM_MARKERS);
  say("contact: form present (app Worker)");
  expectNoFallback("/contact?_rsc=health", fresh, now, log);
  say("contact: no fallback (app Worker)");

  const script = /\/_next\/static\/[^"'\s<>]*\.js/.exec(contact.text);
  if (!script) throw new CheckFailed("/contact", "names no script file under /_next/static/");
  const js = await timed("contact script", script[0]);
  if (js.status !== 200) throw new CheckFailed(script[0], `status ${js.status}`);
  say("contact: page script loads");

  expectPage("/practice-areas/car-accidents", await timed("practice area", "/practice-areas/car-accidents"), ["Car Accident"]);
  say("practice area: ok");

  if (withHealth) {
    const health = await timed("api health", "/api/health");
    if (health.status === 404) {
      say("database: not deployed yet");
      log("::warning::/api/health answers 404: the endpoint is not deployed yet (waiting for the production deploy approval)");
    } else {
      let body = null;
      try {
        body = JSON.parse(health.text);
      } catch {
        // not JSON: handled below
      }
      if (health.status !== 200 || !body || body.ok !== true || body.status !== "healthy") {
        // OPS-348: the class of a database failure (a fixed list in the app), only in the plain alphabet and short.
        const cls = typeof body?.databaseFailure === "string" && /^[A-Za-z0-9 ]{1,30}$/.test(body.databaseFailure) ? `, class: ${body.databaseFailure}` : "";
        const failing = Array.isArray(body?.failing) ? ` (failing: ${body.failing.map((f) => String(f).slice(0, 30)).join(", ")}${cls})` : "";
        throw new CheckFailed("/api/health", `status ${health.status}${failing}`);
      }
      say("database: ok");
      // The last check of the run: a server error count never hides a page or database failure.
      say(checkErrors(body, { max: maxErrors3h, now, log }));
      say(checkHeld(body, { now, log }));
      // The deploy probe passes pathTest false (probe.mjs): staging runs no cron, so its result would
      // only age, and a deploy check must not go red for a cron. The monitor Worker reads it.
      if (pathTest) say(checkPathTest(body, { now, log }));
    }
  }

  say("health: OK");
  return lines;
}
