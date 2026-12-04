import { NextResponse } from "next/server";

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
 */
export async function POST() {
  const deps = realDeps();
  if (!deps.rehearsal) return new NextResponse(null, { status: 404 });

  const limit = await checkRateLimit("lead-pointer-selftest", 3);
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
    if (result.ok)
      return NextResponse.json({ ok: true, pageId: result.pageId });
    return NextResponse.json(
      { ok: false, reason: String(result.reason).slice(0, 60) },
      { status: 502 },
    );
  } catch {
    return NextResponse.json(
      { ok: false, reason: "pointer failed" },
      { status: 502 },
    );
  }
}
