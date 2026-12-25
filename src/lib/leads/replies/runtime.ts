/**
 * Automatic lead replies: what a request reads from the Worker (the vars, the secrets, the D1
 * binding, the drafts binding). Kept apart from the rules so every rule file stays pure.
 */
import "server-only";

import type { D1Like } from "@/lib/db/d1Client";
import type { DraftsBinding } from "@/lib/leads/drafts";
import { siteUrl } from "@/lib/seo/canonical";

import {
  clientRecipientAllowed,
  readFlags,
  type FlagEnv,
  type RecipientVerdict,
  type ReplyFlags,
} from "./flags";

type WorkerEnv = FlagEnv & {
  DB?: D1Like;
  CREW_AI_DRAFTS?: DraftsBinding;
};

async function cfEnv(): Promise<WorkerEnv> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    return env as unknown as WorkerEnv;
  } catch {
    return {};
  }
}

const NAMES = [
  "LEAD_INSTANT_NOTE_SINCE",
  "LEAD_SORTING",
  "LEAD_APPROVAL_QUEUE",
  "LEAD_INBOX",
  "LEAD_CLIENT_SENDER",
  "LEAD_TEST_RECIPIENTS",
  "LEAD_INBOX_SECRET",
] as const;

/** The switch values, from the Worker's vars first, then the process (next dev, tests). */
export async function flagEnv(): Promise<FlagEnv> {
  const env = await cfEnv();
  const out: FlagEnv = {};
  for (const name of NAMES) {
    const v = env[name] ?? process.env[name];
    if (typeof v === "string") out[name] = v;
  }
  return out;
}

export async function replyFlags(): Promise<ReplyFlags> {
  return readFlags(await flagEnv());
}

/** The D1 binding, or null where there is none (Supabase mode, next dev, a build). */
export async function repliesDb(): Promise<D1Like | null> {
  return (await cfEnv()).DB ?? null;
}

export async function sortingBinding(): Promise<DraftsBinding | null> {
  return (await cfEnv()).CREW_AI_DRAFTS ?? null;
}

/** The key that signs Reply-To addresses, or null when the Worker has none. */
export async function inboxSecret(): Promise<string | null> {
  const v = (await flagEnv()).LEAD_INBOX_SECRET ?? "";
  return v.length >= 32 ? v : null;
}

/** The staging recipient guard for this request's site. */
export async function recipientVerdict(to: {
  email?: string | null;
  phone?: string | null;
}): Promise<RecipientVerdict> {
  return clientRecipientAllowed(await flagEnv(), siteUrl(), to);
}
