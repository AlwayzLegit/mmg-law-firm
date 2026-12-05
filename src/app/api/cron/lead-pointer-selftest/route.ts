import { NextResponse } from "next/server";

import { buildDraftFacts } from "@/lib/leads/draft-rules";
import { draftWith, realDraftDeps } from "@/lib/leads/drafts";
import { buildLeadInput, realDeps } from "@/lib/leads/pointer";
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
 * Any other or missing body keeps the pointer case above. Nothing is ever sent to a visitor.
 */
export async function POST(request?: Request) {
  const deps = realDeps();
  if (!deps.rehearsal) return new NextResponse(null, { status: 404 });

  let kase: "pointer" | "reply-draft" = "pointer";
  try {
    const body: unknown = request ? await request.json() : null;
    if (
      body &&
      typeof body === "object" &&
      (body as { case?: unknown }).case === "reply-draft"
    ) {
      kase = "reply-draft";
    }
  } catch {
    // no body or not JSON: the pointer case
  }

  const limit = await checkRateLimit(
    kase === "reply-draft" ? "reply-draft-selftest" : "lead-pointer-selftest",
    3,
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { ok: false, reason: "rate limited" },
      { status: 429 },
    );
  }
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
    const drafted = await draftWith(await realDraftDeps(), {
      leadId: id,
      facts: buildDraftFacts({
        fullName: "Test Person",
        practiceArea: "car-accidents",
        city: "glendale",
        description:
          "This is a rehearsal enquiry written by the deploy check. Nobody is waiting for a reply.",
      }),
    });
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
