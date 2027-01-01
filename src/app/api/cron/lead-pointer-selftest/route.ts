import { NextResponse } from "next/server";

import { runAfterResponse } from "@/lib/after-response";
import {
  NO_REPLY_NEEDED,
  STAFF_NOTE,
  buildDraftFacts,
} from "@/lib/leads/draft-rules";
import {
  decideDraftWith,
  type DraftAuditEntry,
} from "@/lib/leads/draft-decision";
import {
  draftKey,
  draftWith,
  realDraftDeps,
  recordDraftOutcome,
  storeDraftWith,
} from "@/lib/leads/drafts";
import { openIntakeItems } from "@/lib/leads/intake-prep";
import {
  deletePrepWith,
  prepKey,
  prepWith,
  readPrepWith,
} from "@/lib/leads/intake-prep-store";
import { buildLeadInput, realDeps } from "@/lib/leads/pointer";
import { runPushSelftest } from "@/lib/push/selftest";
import {
  DESK_NAME,
  deviceStore,
  pushAlertsOn,
  vapidFromEnv,
} from "@/lib/push/site";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Staging proof of the lead pointer (OPS-372). It sends ONE rehearsal pointer (source Form, kind
 * "selftest") through the LEADS binding and answers { ok, pageId } or { ok: false, reason }, so the
 * deploy workflow can print "lead pointer selftest: ok page [id]" and the row on the Leads board
 * proves the path end to end. It holds no visitor data, writes no lead and no event marker.
 *
 * It answers 404 anywhere LEADS_REHEARSAL is not "1": that is staging only (wrangler.jsonc). There
 * is no bearer secret: the deploy workflow holds no CRON_SECRET and a new secret is the owner's to
 * add. The risk is a rehearsal row on the board, so it is capped here (3 an hour) and by
 * crew-intake's own hourly cap, and the row says rehearsal. POST only: other methods answer 405.
 *
 * With the body {"case":"reply-draft"} (OPS-379) it rehearses the reply draft instead: one
 * rehearsal pointer, then a draft for a made-up enquiry (no real person, no database row) written
 * to the staging bucket as lead-drafts/selftest-[8 hex].json, then that same row moved to Draft
 * ready. It answers { ok, pageId, chars } or { ok: false, reason }, so the deploy workflow can
 * print "reply draft selftest: ok page [id], [n] characters". It has its own cap of 3 an hour.
 * Since OPS-728 it also drafts after the answer is sent, the way the real enquiry route does
 * (runAfterResponse, so waitUntil): a made-up id selftest-after-[8 hex], an enquiry with no matter
 * and no city, then selftest-note-[8 hex], an enquiry that says it is a test and gets no draft. A
 * LEADS binding of null (no board row moves), and each outcome recorded as a draft-ok,
 * draft-none or draft-failed marker. The answer body and the deploy line stay as they were; the
 * outcome shows on /api/health (leads.drafts24h, leads.lastDraftFailure), so a run can tell
 * whether the after-response path drafts without a visitor.
 *
 * With the body {"case":"draft-approval"} (OPS-496) it rehearses the approval of a reply draft: no
 * pointer and no database row, three made-up drafts written to the staging bucket as
 * lead-drafts/selftest-[8 hex].json, and the real decision code (decideDraftWith) run with a sender
 * and an audit that only count. It answers { ok, before, send, same, again, edit, edited, drop,
 * audit }, so the deploy workflow can print "draft approval selftest: before press 0, send 1 same
 * yes, again 0, edit 1 edited yes, drop 0, audit 3". ok is true only when every value is that
 * expected one. It has its own cap of 3 an hour.
 *
 * With the body {"case":"intake-prep"} (OPS-497) it rehearses the staff prep note: no pointer and
 * no database row, two made-up enquiries (A: no practice area and two dates in words, B: a picked
 * practice area and no date) go through the real prepWith and the CREW_AI_DRAFTS binding, are read
 * back from the staging bucket as lead-prep/selftest-[8 hex].json, then deleted. It answers { ok,
 * likelyA, datesA, verbatimA, datesB, openItems, stored, deleted }, so the deploy workflow can
 * print "intake prep selftest: likely A [slug], dates A [n] verbatim yes, dates B 0, open items 6,
 * stored yes, deleted yes". ok is true only when datesB is 0, every date of A is a word for word
 * quote, openItems is 6, and stored and deleted are true. It has its own cap of 3 an hour.
 *
 * With the body {"case":"phone-alert"} (OPS-495) it rehearses the desk's phone alert: the real
 * sender with this Worker's VAPID keys and PUSH_ALERTS switch, to one made-up device whose keys exist
 * only for this check, through a fetch that never leaves the Worker and checks the signature and
 * decrypts the alert as a phone would; plus one made-up device saved and removed in the real device
 * store. It answers { ok, keys, switchOn, status, signed, decrypted, audit, store } (counts and yes or
 * no only, never a key or an endpoint), so the deploy workflow can print "phone alert selftest: ...".
 * It has its own cap of 3 an hour.
 *
 * With the body {"case":"sign-in-link"} (OPS-813) it rehearses "Email me a sign-in link": two
 * made-up staff admins on example.com in the real database, a mailer that only captures, the real
 * link code. It answers { ok, neutral, forward, signedIn, reuseRefused, olderRefused,
 * expiredRefused, noOnboarding, audited } (yes or no only, never a link or a token) and deletes
 * every row it made, so the deploy workflow can print "sign-in link selftest: neutral yes, ...".
 * It has its own cap of 3 an hour. Any other or missing body keeps the pointer case above. Nothing
 * is ever sent to a visitor or to a phone.
 */
export async function POST(request: Request) {
  const deps = realDeps();
  if (!deps.rehearsal) return new NextResponse(null, { status: 404 });

  let kase:
    | "pointer"
    | "reply-draft"
    | "draft-approval"
    | "intake-prep"
    | "phone-alert"
    | "sign-in-link" = "pointer";
  try {
    const body: unknown = await request.json();
    const asked =
      body && typeof body === "object"
        ? (body as { case?: unknown }).case
        : undefined;
    if (
      asked === "reply-draft" ||
      asked === "draft-approval" ||
      asked === "intake-prep" ||
      asked === "phone-alert" ||
      asked === "sign-in-link"
    )
      kase = asked;
  } catch {
    // no body or not JSON: the pointer case
  }

  const limit = await checkRateLimit(
    kase === "reply-draft"
      ? "reply-draft-selftest"
      : kase === "draft-approval"
        ? "draft-approval-selftest"
        : kase === "intake-prep"
          ? "intake-prep-selftest"
          : kase === "phone-alert"
            ? "phone-alert-selftest"
            : kase === "sign-in-link"
              ? "sign-in-link-selftest"
              : "lead-pointer-selftest",
    3,
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { ok: false, reason: "rate limited" },
      { status: 429 },
    );
  }
  if (kase === "draft-approval") return draftApprovalCase();
  if (kase === "intake-prep") return intakePrepCase();
  if (kase === "phone-alert") return phoneAlertCase();
  if (kase === "sign-in-link") return signInLinkCase();
  if (!deps.binding) {
    return NextResponse.json(
      { ok: false, reason: "no LEADS binding" },
      { status: 503 },
    );
  }

  const id = `selftest-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  try {
    const result = await deps.binding.createLead(
      buildLeadInput(
        {
          subjectId: id,
          source: "Form",
          kind: "selftest",
          receivedAt: new Date(),
          adminPath: "/admin/leads",
        },
        { siteBase: deps.siteBase, rehearsal: true },
      ),
    );
    if (!result.ok) {
      return NextResponse.json(
        { ok: false, reason: String(result.reason).slice(0, 60) },
        { status: 502 },
      );
    }
    if (kase === "pointer")
      return NextResponse.json({ ok: true, pageId: result.pageId });

    // The reply-draft case: the pointer above is the board row; the draft is for a made-up enquiry.
    const facts = buildDraftFacts({
      fullName: "Test Person",
      practiceArea: "car-accidents",
      city: "glendale",
      description:
        // An ordinary enquiry on purpose: one that says it is a test gets no reply draft.
        "Another driver ran a red light and hit my car last week. My neck still hurts. I would like to talk to someone about it.",
    });
    const drafted = await draftWith(await realDraftDeps(), {
      leadId: id,
      facts,
    });
    afterResponseRehearsal();
    if (!drafted.ok) {
      return NextResponse.json(
        { ok: false, reason: String(drafted.reason).slice(0, 60) },
        { status: 502 },
      );
    }
    return NextResponse.json({
      ok: true,
      pageId: result.pageId,
      chars: drafted.chars,
    });
  } catch {
    return NextResponse.json(
      { ok: false, reason: "pointer failed" },
      { status: 502 },
    );
  }
}

/**
 * OPS-728: a draft after the response, as the real enquiry route does it. It reads its dependencies
 * inside the task (as draftForLead does), moves no board row (LEADS binding null) and records its
 * outcome as a marker, so /api/health says whether this path drafts. This one is the plainest real
 * enquiry, with no matter and no city, which the contact form sends most of the time: the stored text
 * must name neither. Then the other side, an enquiry that says it is a test: no reply to it is the
 * right answer, so that is no failure (draft-none), and lead-drafts/selftest-note-[8 hex].json must not exist.
 */
function afterResponseRehearsal(): void {
  const hex = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const afterId = `selftest-after-${hex}`;
  const noteId = `selftest-note-${hex}`;
  runAfterResponse("reply-draft-selftest-after", async () => {
    const real = await realDraftDeps();
    const deps = { ...real, leads: { binding: null } };
    const result = await draftWith(deps, {
      leadId: afterId,
      facts: buildDraftFacts({
        fullName: "Alex Sample",
        description:
          "I was hurt in a crash on my way to work on Tuesday and I have been to urgent care. Can someone call me about what to do next?",
      }),
    });
    await recordDraftOutcome(afterId, result);

    const note = await draftWith(deps, {
      leadId: noteId,
      facts: buildDraftFacts({
        fullName: "TEST Entry",
        description:
          "TEST enquiry from a check of the test site. Not a real person. Please ignore.",
      }),
    });
    const noReply =
      !note.ok &&
      (note.reason === NO_REPLY_NEEDED ||
        note.reason === `rule: ${STAFF_NOTE}`);
    await recordDraftOutcome(
      noteId,
      noReply ? { ok: false, reason: NO_REPLY_NEEDED } : note,
    );
  });
}

/**
 * The OPS-496 rehearsal. Three made-up drafts (no person, no database row) go through the real
 * decideDraftWith with a counting sender: a press on the unchanged draft sends it once, a second
 * press sends nothing, an edited text is what goes out, and a drop sends nothing. The objects are
 * deleted at the end.
 */
async function draftApprovalCase(): Promise<NextResponse> {
  const bucket = (await realDraftDeps()).bucket;
  if (!bucket) {
    return NextResponse.json(
      { ok: false, reason: "no bucket" },
      { status: 503 },
    );
  }
  const hex = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const ids = [`selftest-${hex()}`, `selftest-${hex()}`, `selftest-${hex()}`];
  const storedText = "Rehearsal draft. Nobody is waiting for this reply.";
  const editedText = "Rehearsal draft, edited by the deploy check.";
  try {
    const sent: string[] = [];
    const audits: DraftAuditEntry[] = [];
    const deps = {
      bucket,
      send: async (_leadId: string, body: string) => {
        sent.push(body);
        return { ok: true as const };
      },
      audit: (e: DraftAuditEntry) => {
        audits.push(e);
      },
    };
    for (const id of ids) await storeDraftWith(bucket, id, storedText);

    const before = sent.length;
    await decideDraftWith(deps, {
      leadId: ids[0],
      actorId: "selftest",
      action: "send",
    });
    const send = sent.length - before;
    const same = sent[0] === storedText;
    const afterFirst = sent.length;
    await decideDraftWith(deps, {
      leadId: ids[0],
      actorId: "selftest",
      action: "send",
    });
    const again = sent.length - afterFirst;
    const afterSecond = sent.length;
    await decideDraftWith(deps, {
      leadId: ids[1],
      actorId: "selftest",
      action: "send",
      editedBody: editedText,
    });
    const edit = sent.length - afterSecond;
    const edited = sent[sent.length - 1] === editedText;
    const afterThird = sent.length;
    await decideDraftWith(deps, {
      leadId: ids[2],
      actorId: "selftest",
      action: "dropped",
    });
    const drop = sent.length - afterThird;

    const answer = {
      before,
      send,
      same,
      again,
      edit,
      edited,
      drop,
      audit: audits.length,
    };
    const expected =
      before === 0 &&
      send === 1 &&
      same &&
      again === 0 &&
      edit === 1 &&
      edited &&
      drop === 0 &&
      audits.length === 3;
    return NextResponse.json(
      expected
        ? { ok: true, ...answer }
        : { ok: false, reason: "unexpected", ...answer },
      { status: expected ? 200 : 502 },
    );
  } catch {
    return NextResponse.json(
      { ok: false, reason: "approval failed" },
      { status: 502 },
    );
  } finally {
    for (const id of ids) {
      try {
        await bucket.delete?.(draftKey(id));
      } catch {
        // a leftover selftest object is harmless
      }
    }
  }
}

const PREP_A =
  "Rear-ended on Brand Blvd on 2026-11-02. The insurer wrote that I must answer by December 20.";
const PREP_B = "A neighbour's dog bit my hand at the park.";

/**
 * The OPS-497 rehearsal. Two made-up enquiries (no person, no database row) go through the real
 * prepWith and the binding; each note is read back from the bucket and deleted. A has no practice
 * area and two dates in words; B has a picked practice area and no date, so it must come back with
 * no date. Nothing is sent to anyone.
 */
async function intakePrepCase(): Promise<NextResponse> {
  const { binding, bucket } = await realDraftDeps();
  if (!bucket || !binding) {
    return NextResponse.json(
      { ok: false, reason: bucket ? "no binding" : "no bucket" },
      { status: 503 },
    );
  }
  const hex = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const idA = `selftest-${hex()}`;
  const idB = `selftest-${hex()}`;
  const deps = { binding, bucket };
  try {
    const a = await prepWith(deps, {
      leadId: idA,
      input: { description: PREP_A },
    });
    const b = await prepWith(deps, {
      leadId: idB,
      input: { practiceArea: "dog-bites", description: PREP_B },
    });
    if (!a.ok || !b.ok) {
      const reason = !a.ok ? a.reason : !b.ok ? b.reason : "failed";
      return NextResponse.json(
        { ok: false, reason: String(reason).slice(0, 60) },
        { status: 502 },
      );
    }
    const readA = await readPrepWith(bucket, idA);
    const readB = await readPrepWith(bucket, idB);
    const stored = Boolean(readA && readB);
    const flat = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
    const verbatimA = (readA?.dates ?? []).every((d) =>
      flat(PREP_A).includes(flat(d.quote)),
    );
    const delA = await deletePrepWith(bucket, idA);
    const delB = await deletePrepWith(bucket, idB);
    const deleted =
      delA &&
      delB &&
      (await readPrepWith(bucket, idA)) === null &&
      (await readPrepWith(bucket, idB)) === null;
    const answer = {
      likelyA: a.prep.likelyArea ?? "unclear",
      datesA: a.prep.dates.length,
      verbatimA,
      datesB: b.prep.dates.length,
      openItems: openIntakeItems({}).length,
      stored,
      deleted,
    };
    const expected =
      answer.datesB === 0 &&
      verbatimA &&
      answer.openItems === 6 &&
      stored &&
      deleted;
    return NextResponse.json(
      expected
        ? { ok: true, ...answer }
        : { ok: false, reason: "unexpected", ...answer },
      { status: expected ? 200 : 502 },
    );
  } catch {
    return NextResponse.json(
      { ok: false, reason: "prep failed" },
      { status: 502 },
    );
  } finally {
    for (const id of [idA, idB]) {
      try {
        await bucket.delete?.(prepKey(id));
      } catch {
        // a leftover selftest object is harmless
      }
    }
  }
}

/** OPS-495: the desk's phone alert, end to end inside the Worker. See the comment on POST. */
async function phoneAlertCase() {
  try {
    const [vapid, enabled, realStore] = await Promise.all([
      vapidFromEnv(),
      pushAlertsOn(),
      deviceStore(),
    ]);
    const out = await runPushSelftest({
      vapid,
      enabled,
      realStore,
      appName: DESK_NAME,
    });
    return NextResponse.json(out, { status: out.ok ? 200 : 500 });
  } catch {
    return NextResponse.json(
      { ok: false, reason: "phone alert selftest failed" },
      { status: 500 },
    );
  }
}

/** OPS-813: the admin sign-in link, end to end against the real database. See the comment on POST. */
async function signInLinkCase() {
  try {
    const { getBetterAuth } = await import("@/lib/auth/better");
    const { runSignInLinkSelftest } =
      await import("@/lib/auth/signin-selftest");
    const { auth, db } = await getBetterAuth();
    const ctx = await auth.$context;
    const out = await runSignInLinkSelftest({
      db,
      // The way the callback opens a session, without setting a cookie on this answer.
      createSession: async (userId) =>
        Boolean(await ctx.internalAdapter.createSession(userId)),
    });
    return NextResponse.json(out, { status: out.ok ? 200 : 502 });
  } catch {
    return NextResponse.json(
      { ok: false, reason: "sign-in link selftest failed" },
      { status: 502 },
    );
  }
}
