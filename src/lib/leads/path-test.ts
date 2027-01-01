/**
 * The daily rehearsal of the after-response lead path (OPS-736, part 1 of OPS-730). A silent break
 * in the chain that runs after an enquiry is answered (the pointer to the Leads board, the reply
 * draft, the firm's email, the desk's phone alert) left the enquiries of Dec 17 and 18 with no
 * reply draft (OPS-727). Once a day the production cron runs ONE made-up, plainly marked enquiry
 * through the same functions the real route calls and writes the result as a small marker, which
 * /api/health shows (leads.pathTest) and the health monitor checks (scripts/health/checks.mjs).
 *
 * What it touches: one rehearsal row on the Leads board (kind "daily test", rehearsal true, moved
 * to Draft ready by the draft stage), one reply draft for a made-up person inside crew-ai's day
 * budget (deleted again), one email to Resend's own test inbox (delivered@resend.dev, it reaches
 * no one), and the phone alert built, signed and decrypted for a made-up device (sent to no phone).
 * What it never touches: a row in the leads table, a visitor, a real phone, the firm's inbox. The
 * made-up id starts selftest- so /api/health counts a failed draft of it as a rehearsal.
 *
 * Standards: synthetic transaction monitoring (a scripted, labelled transaction through the real
 * path); data minimisation (a made-up enquiry, the marker holds words, counts and times only, no
 * page id and no text); fail soft (nothing here throws).
 *
 * Every dependency is injected, so the unit tests run it with fakes. The real wiring is at the
 * bottom (runLeadPathTest, readPathTest).
 */
import { sendWithRetry } from "@/lib/email/retry";

import {
  cleanReason,
  eventBucket,
  recordLeadEventWith,
  type EventBucket,
} from "./lead-events";
import { buildDraftFacts } from "./draft-rules";
import {
  deleteDraftWith,
  draftWith,
  realDraftDeps,
  type DraftBucket,
  type DraftDeps,
  type DraftResult,
} from "./drafts";
import { buildLeadInput, type LeadsBinding } from "./pointer";

export const PATH_TEST_LAST_KEY = "lead-events/path-test/last.json";
export const PATH_TEST_FIRST_KEY = "lead-events/path-test/first.json";
export const PATH_TEST_STAGES = ["pointer", "draft", "email", "alert"] as const;
export type PathTestStage = (typeof PATH_TEST_STAGES)[number];
export const PATH_TEST_WORDS = ["ok", "failed", "skipped"] as const;
export type PathTestWord = (typeof PATH_TEST_WORDS)[number];

/** Resend's own test inbox: it accepts the mail and delivers it to no one. */
export const PATH_TEST_EMAIL_TO = "delivered@resend.dev";
const BUCKET_TIMEOUT_MS = 3_000;

export type PathTestBucket = EventBucket & DraftBucket;

export type PathTestPush = {
  keys: boolean;
  switchOn: boolean;
  status: string;
  signed: boolean;
  decrypted: boolean;
  audit: number;
};

export type PathTestDeps = {
  /** The LEADS binding (crew-intake); null when this Worker has none. */
  binding: LeadsBinding | null;
  siteBase: string;
  /** The real draft dependencies: crew-ai binding, bucket and the LEADS binding for Draft ready. */
  draft: DraftDeps;
  sendEmail: (m: {
    to: string;
    subject: string;
    html: string;
  }) => Promise<{ ok: boolean; id?: string; error?: string }>;
  /** Retry between email tries; tests pass no delays. */
  retry?: { delays?: number[]; sleep?: (ms: number) => Promise<void> };
  /** The sender of the phone alert for a made-up device (runPushSelftest without its store check). */
  pushSelftest: () => Promise<PathTestPush>;
  /** How many desk devices are subscribed; null when it cannot be read. */
  devices: () => Promise<number | null>;
  bucket: PathTestBucket | null;
  /** True where LEADS_REHEARSAL is "1" (staging): the only place a stage may be switched off. */
  rehearsalSwitch: boolean;
  now?: () => Date;
  hex?: () => string;
};

export type PathTestResult = {
  at: string;
  ok: boolean;
  stages: Record<PathTestStage, PathTestWord>;
  reasons: Partial<Record<PathTestStage, string>>;
  devices: number | null;
};

/** What /api/health shows: the newest result, and the time of the first one (for the quiet record). */
export type PathTestRead = {
  at: string;
  firstAt: string | null;
  ok: boolean;
  stages: Record<PathTestStage, PathTestWord>;
  devices: number | null;
};

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const defaultHex = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);

function reasonOf(err: unknown): string {
  return cleanReason(err instanceof Error ? err.name.toLowerCase() : "error");
}

/**
 * Runs the rehearsal once and stores the result. Never throws. `off` names one stage to leave out
 * (staging only: honoured only where LEADS_REHEARSAL is "1"), so the deploy check can see that a
 * stage that does not work shows on /api/health and would raise the monitor's alarm.
 */
export async function runLeadPathTestWith(
  deps: PathTestDeps,
  opts: { off?: string | null } = {},
): Promise<PathTestResult> {
  const now = (deps.now ?? (() => new Date()))();
  const id = `selftest-daily-${(deps.hex ?? defaultHex)()}`;
  const off: PathTestStage | null =
    deps.rehearsalSwitch && PATH_TEST_STAGES.includes(opts.off as PathTestStage)
      ? (opts.off as PathTestStage)
      : null;

  const stages: Record<PathTestStage, PathTestWord> = {
    pointer: "failed",
    draft: "failed",
    email: "failed",
    alert: "failed",
  };
  const reasons: Partial<Record<PathTestStage, string>> = {};
  const fail = (stage: PathTestStage, reason: string) => {
    stages[stage] = "failed";
    reasons[stage] = cleanReason(reason);
  };

  // (b) The pointer: one rehearsal row on the Leads board. Rehearsal is true here too, on production.
  if (off === "pointer") fail("pointer", "switched off");
  else if (!deps.binding) fail("pointer", "no binding");
  else {
    try {
      const made = await deps.binding.createLead(
        buildLeadInput(
          {
            subjectId: id,
            source: "Form",
            kind: "daily test",
            receivedAt: now,
            adminPath: "/admin/leads",
          },
          { siteBase: deps.siteBase, rehearsal: true },
        ),
      );
      if (made.ok) stages.pointer = "ok";
      else fail("pointer", String(made.reason).slice(0, 40));
    } catch (err) {
      fail("pointer", reasonOf(err));
    }
  }

  // (c) The reply draft, only when the pointer reached the board (as the real route does).
  if (off === "draft") fail("draft", "switched off");
  else if (stages.pointer !== "ok") fail("draft", "not run");
  else {
    try {
      const facts = buildDraftFacts({
        fullName: "Test Person",
        practiceArea: "car-accidents",
        city: "glendale",
        description:
          // An ordinary enquiry on purpose: one that says it is a test gets no reply draft.
          "Another driver ran a red light and hit my car last week. My neck still hurts. I would like to talk to someone about it.",
      });
      const result: DraftResult = await draftWith(
        deps.draft,
        { leadId: id, facts },
        now,
      );
      // The same marker the real route records, so /api/health counts this draft as it counts any.
      await recordLeadEventWith(
        deps.bucket,
        result.ok ? "draft-ok" : "draft-failed",
        id,
        now,
        result.ok ? undefined : result.reason,
      );
      if (result.ok) stages.draft = "ok";
      // A day's budget spent by real enquiries is not a break in the path.
      else if (result.reason === "budget") {
        stages.draft = "skipped";
        reasons.draft = "budget";
      } else fail("draft", result.reason);
      await deleteDraftWith(deps.bucket, id);
    } catch (err) {
      fail("draft", reasonOf(err));
    }
  }

  // (d) The email, to Resend's test inbox. "ok" only with a message id: sendEmail answers ok with
  // no id when the key or the sender address is missing (a silent stub).
  if (off === "email") fail("email", "switched off");
  else {
    try {
      const sent = await sendWithRetry(
        () =>
          deps.sendEmail({
            to: PATH_TEST_EMAIL_TO,
            subject: "[rehearsal] MMG Law daily lead path test",
            html: "<p>This is the daily test of the lead path. It holds no enquiry and no person's data. No action is needed.</p>",
          }),
        deps.retry,
      );
      if (sent.ok && sent.id) stages.email = "ok";
      else fail("email", sent.ok ? "no message id" : (sent.error ?? "other"));
    } catch (err) {
      fail("email", reasonOf(err));
    }
  }

  // (e) The phone alert for a made-up device: keys, switch, signed and decrypted.
  if (off === "alert") fail("alert", "switched off");
  else {
    try {
      const p = await deps.pushSelftest();
      if (
        p.keys &&
        p.switchOn &&
        p.status === "ok" &&
        p.signed &&
        p.decrypted &&
        p.audit === 1
      )
        stages.alert = "ok";
      else if (!p.keys) fail("alert", "no keys");
      else if (!p.switchOn) fail("alert", "alerts off");
      else if (p.status !== "ok")
        fail("alert", `status ${p.status.replace(/_/g, " ")}`);
      else if (!p.signed) fail("alert", "not signed");
      else if (!p.decrypted) fail("alert", "not decrypted");
      else fail("alert", "no audit");
    } catch (err) {
      fail("alert", reasonOf(err));
    }
  }

  // The desk devices subscribed to the alert. None is a fail: the alert would reach no phone.
  let devices: number | null = null;
  try {
    devices = await deps.devices();
  } catch {
    devices = null;
  }

  const ok =
    PATH_TEST_STAGES.every(
      (s) => stages[s] === "ok" || stages[s] === "skipped",
    ) &&
    devices !== null &&
    devices >= 1;
  const result: PathTestResult = {
    at: now.toISOString(),
    ok,
    stages,
    reasons,
    devices,
  };

  // (h) The marker. First time only: the first.json, which starts the monitor's quiet 24 hours.
  try {
    if (deps.bucket) {
      await within(
        Promise.resolve(
          deps.bucket.put(PATH_TEST_LAST_KEY, JSON.stringify(result), {
            httpMetadata: { contentType: "application/json" },
          }),
        ),
        BUCKET_TIMEOUT_MS,
      );
      const first = await within(
        Promise.resolve(deps.bucket.get(PATH_TEST_FIRST_KEY)),
        BUCKET_TIMEOUT_MS,
      );
      if (!first) {
        await within(
          Promise.resolve(
            deps.bucket.put(
              PATH_TEST_FIRST_KEY,
              JSON.stringify({ at: result.at }),
              { httpMetadata: { contentType: "application/json" } },
            ),
          ),
          BUCKET_TIMEOUT_MS,
        );
      }
    }
  } catch {
    console.warn("[leads] path test marker not written");
  }
  return result;
}

const isWord = (v: unknown): v is PathTestWord =>
  typeof v === "string" && (PATH_TEST_WORDS as readonly string[]).includes(v);

function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = new Date(v);
  return Number.isFinite(t.getTime()) ? t.toISOString() : null;
}

/**
 * The newest result for /api/health: both markers read within 3 seconds, every field checked
 * against the closed lists. Null when there is none, it cannot be read or a field is not as
 * written (an unknown stage word is never passed on). Never throws.
 */
export async function readPathTestWith(
  bucket: Pick<DraftBucket, "get"> | null,
): Promise<PathTestRead | null> {
  if (!bucket) return null;
  try {
    const read = async (key: string): Promise<unknown> => {
      const obj = await bucket.get(key);
      return obj ? (JSON.parse(await obj.text()) as unknown) : null;
    };
    const [last, first] = await within(
      Promise.all([read(PATH_TEST_LAST_KEY), read(PATH_TEST_FIRST_KEY)]),
      BUCKET_TIMEOUT_MS,
    );
    if (!last || typeof last !== "object") return null;
    const m = last as {
      at?: unknown;
      ok?: unknown;
      stages?: unknown;
      devices?: unknown;
    };
    const at = isoOrNull(m.at);
    if (!at || typeof m.ok !== "boolean") return null;
    const s = (m.stages ?? {}) as Record<string, unknown>;
    if (!PATH_TEST_STAGES.every((k) => isWord(s[k]))) return null;
    const devices =
      typeof m.devices === "number" &&
      Number.isInteger(m.devices) &&
      m.devices >= 0
        ? m.devices
        : null;
    const firstAt =
      first && typeof first === "object"
        ? isoOrNull((first as { at?: unknown }).at)
        : null;
    return {
      at,
      firstAt,
      ok: m.ok,
      stages: {
        pointer: s.pointer as PathTestWord,
        draft: s.draft as PathTestWord,
        email: s.email as PathTestWord,
        alert: s.alert as PathTestWord,
      },
      devices,
    };
  } catch {
    console.warn("[leads] path test not read");
    return null;
  }
}

// ── The real wiring, read per request ───────────────────────────────────────

/** Runs the rehearsal with this Worker's own bindings. Never throws. */
export async function runLeadPathTest(
  opts: { off?: string | null } = {},
): Promise<PathTestResult> {
  const [pointer, { sendEmail }, push, pushSelf] = await Promise.all([
    import("./pointer"),
    import("@/lib/email/resend"),
    import("@/lib/push/site"),
    import("@/lib/push/selftest"),
  ]);
  const draft = await realDraftDeps();
  const real = pointer.realDeps();
  return runLeadPathTestWith(
    {
      binding: real.binding,
      siteBase: real.siteBase,
      draft,
      sendEmail,
      pushSelftest: async () => {
        const [vapid, enabled] = await Promise.all([
          push.vapidFromEnv(),
          push.pushAlertsOn(),
        ]);
        // No real store: the made-up device is saved and removed in memory only, so this stage
        // never writes a device to the bucket.
        const out = await pushSelf.runPushSelftest({
          vapid,
          enabled,
          realStore: null,
          appName: push.DESK_NAME,
        });
        return out;
      },
      devices: async () => {
        const store = await push.deviceStore();
        return store ? (await store.listAll()).length : null;
      },
      bucket: draft.bucket as PathTestBucket | null,
      rehearsalSwitch: real.rehearsal,
    },
    opts,
  );
}

/** The newest result from this Worker's own bucket, for /api/health. */
export async function readPathTest(): Promise<PathTestRead | null> {
  return readPathTestWith(eventBucket());
}
