import { NextResponse } from "next/server";

import { runAfterResponse } from "@/lib/after-response";
import { buildDraftFacts } from "@/lib/leads/draft-rules";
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
import { buildLeadInput, realDeps } from "@/lib/leads/pointer";
import { runPushSelftest } from "@/lib/push/selftest";
import { DESK_NAME, deviceStore, pushAlertsOn, vapidFromEnv } from "@/lib/push/site";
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
 * Since OPS-728 it also schedules ONE more draft after the answer is sent, the way the real
 * enquiry route does (runAfterResponse, so waitUntil): a second made-up id selftest-after-[8 hex],
 * the same made-up facts, a LEADS binding of null (no board row moves), and its outcome recorded
 * as a draft-ok or draft-failed marker. The answer body and the deploy line stay as they were; the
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
 * With the body {"case":"phone-alert"} (OPS-495) it rehearses the desk's phone alert: the real
 * sender with this Worker's VAPID keys and PUSH_ALERTS switch, to one made-up device whose keys exist
 * only for this check, through a fetch that never leaves the Worker and checks the signature and
 * decrypts the alert as a phone would; plus one made-up device saved and removed in the real device
 * store. It answers { ok, keys, switchOn, status, signed, decrypted, audit, store } (counts and yes or
 * no only, never a key or an endpoint), so the deploy workflow can print "phone alert selftest: ...".
 * It has its own cap of 3 an hour. Any other or missing body keeps the pointer case above. Nothing
 * is ever sent to a visitor or to a phone.
 */
export async function POST(request: Request) {
  const deps = realDeps();
  if (!deps.rehearsal) return new NextResponse(null, { status: 404 });

  let kase: "pointer" | "reply-draft" | "draft-approval" | "phone-alert" =
    "pointer";
  try {
    const body: unknown = await request.json();
    const asked =
      body && typeof body === "object"
        ? (body as { case?: unknown }).case
        : undefined;
    if (
      asked === "reply-draft" ||
      asked === "draft-approval" ||
      asked === "phone-alert"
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
        : kase === "phone-alert"
          ? "phone-alert-selftest"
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
  if (kase === "phone-alert") return phoneAlertCase();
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
        "This is a rehearsal enquiry written by the deploy check. Nobody is waiting for a reply.",
    });
    const drafted = await draftWith(await realDraftDeps(), {
      leadId: id,
      facts,
    });
    afterResponseRehearsal(facts);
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
 * OPS-728: the same draft again, but after the response, as the real enquiry route does it. It
 * reads its dependencies inside the task (as draftForLead does), moves no board row (LEADS binding
 * null) and records its outcome as a marker, so /api/health says whether this path drafts.
 */
function afterResponseRehearsal(facts: string): void {
  const afterId = `selftest-after-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  runAfterResponse("reply-draft-selftest-after", async () => {
    const real = await realDraftDeps();
    const result = await draftWith(
      { ...real, leads: { binding: null } },
      { leadId: afterId, facts },
    );
    await recordDraftOutcome(afterId, result);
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
