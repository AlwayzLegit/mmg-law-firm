import { NextResponse, type NextRequest } from "next/server";

import { requireCronAuth } from "@/lib/cron/auth";
import { sendEmail } from "@/lib/email/resend";
import { flagEnv, inboxSecret, repliesDb, replyFlags } from "@/lib/leads/replies/runtime";
import { clientFromHeader, readReplySettings } from "@/lib/leads/replies/reply-settings";
import { runRepliesSelftest } from "@/lib/leads/replies/selftest";
import { siteUrl } from "@/lib/seo/canonical";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function rehearsal(): Promise<boolean> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    const v = (env as unknown as { LEADS_REHEARSAL?: string }).LEADS_REHEARSAL;
    return (v ?? process.env.LEADS_REHEARSAL) === "1";
  } catch {
    return process.env.LEADS_REHEARSAL === "1";
  }
}

/**
 * Staging proof of the automatic lead replies (docs/lead-replies.md). POST only.
 *
 * Two locks. It answers 404 anywhere LEADS_REHEARSAL is not "1", which only the staging Worker
 * sets (wrangler.jsonc), and the run itself refuses the production host. Then it needs the
 * token: "Authorization: Bearer <CRON_SECRET>", the same one the cron routes take.
 *
 * It makes a few made-up enquiries in the staging database, runs every rule on them (the
 * staging recipient guard, the instant note and its 24 hour and switch-on rules, sorting, the
 * approval roles, the signed reply address, simulated inbound mail and the holding list, the
 * sender setting) and deletes them. The answer is a list of true and false, plus the five
 * switches as this Worker reads them. No address, name or text is in it.
 */
export async function POST(request: NextRequest) {
  if (!(await rehearsal())) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404 });
  }
  const denied = requireCronAuth(request);
  if (denied) return denied;

  const db = await repliesDb();
  if (!db) return NextResponse.json({ ok: false, reason: "no database" }, { status: 503 });

  const flags = await replyFlags();
  const from = flags.clientSender ? clientFromHeader(await readReplySettings(db)) : undefined;
  const result = await runRepliesSelftest({
    db,
    env: await flagEnv(),
    siteUrl: siteUrl(),
    secret: await inboxSecret(),
    // The one real send: the fixed confirmation, to the first test address, with the same
    // From line the live path would use.
    sendEmail: (mail) => sendEmail({ ...mail, from }),
  });

  return NextResponse.json(
    {
      ...result,
      flags: {
        instantNote: flags.instantNoteSince ? "on" : "off",
        sorting: flags.sorting,
        approvalQueue: flags.approvalQueue ? "on" : "off",
        inbox: flags.inbox ? "on" : "off",
        clientSender: flags.clientSender ? "on" : "off",
      },
    },
    { status: result.ok ? 200 : 500 },
  );
}
