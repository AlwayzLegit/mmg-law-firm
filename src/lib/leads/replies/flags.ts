/**
 * Automatic lead replies: the five switches and the staging recipient guard
 * (docs/lead-replies.md lists every one).
 *
 * Each feature has its own switch, a var in wrangler.jsonc per target, and each is off when the
 * var is missing or empty:
 *
 *   LEAD_INSTANT_NOTE_SINCE  an ISO time. Set: the instant note goes to enquiries created at or
 *                            after that time. The switch carries its own switch-on time, so an
 *                            enquiry created before it can never get a note.
 *   LEAD_SORTING             "on": rules, then the model. "rules": rules only, no model call.
 *   LEAD_APPROVAL_QUEUE      "on": the Needs approval view, the approver alerts, owner and staff only.
 *   LEAD_INBOX               "on": per-enquiry Reply-To addresses and the inbox.
 *   LEAD_CLIENT_SENDER       "on": client-facing mail uses its own From name and address.
 *
 * The guard is not a feature and has no switch: on any host that is not the production site,
 * mail or a text to an enquirer goes only to an address or number in LEAD_TEST_RECIPIENTS.
 * It fails closed: a host this file does not know as production is treated as staging.
 *
 * Pure functions over a plain record, so every rule is tested without a Worker.
 */

export type FlagEnv = Record<string, string | undefined>;

export type ReplyFlags = {
  /** The switch-on time of the instant note, or null when it is off. */
  instantNoteSince: Date | null;
  sorting: "off" | "rules" | "on";
  approvalQueue: boolean;
  inbox: boolean;
  clientSender: boolean;
};

/** The hosts that serve real enquirers. Every other host is a test host. */
export const PRODUCTION_HOSTS: readonly string[] = [
  "www.mmg-lawfirm.com",
  "mmg-lawfirm.com",
];

/** The mail domain of the per-enquiry Reply-To addresses, per site host. */
export const INBOX_DOMAIN = "inbox.mmg-lawfirm.com";
export const INBOX_DOMAIN_STAGING = "inbox-staging.mmg-lawfirm.com";

const on = (v: string | undefined) => (v ?? "").trim().toLowerCase() === "on";

function parseSince(v: string | undefined): Date | null {
  const text = (v ?? "").trim();
  // A full ISO time only: "on" or a bare date would leave the switch-on time to guesswork.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(text))
    return null;
  const t = new Date(text);
  return Number.isFinite(t.getTime()) ? t : null;
}

export function readFlags(env: FlagEnv): ReplyFlags {
  const sorting = (env.LEAD_SORTING ?? "").trim().toLowerCase();
  return {
    instantNoteSince: parseSince(env.LEAD_INSTANT_NOTE_SINCE),
    sorting: sorting === "on" ? "on" : sorting === "rules" ? "rules" : "off",
    approvalQueue: on(env.LEAD_APPROVAL_QUEUE),
    inbox: on(env.LEAD_INBOX),
    clientSender: on(env.LEAD_CLIENT_SENDER),
  };
}

export function hostOf(siteUrl: string | undefined): string {
  try {
    return new URL(siteUrl ?? "").hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** True only on the exact production hosts. */
export function isProductionSite(siteUrl: string | undefined): boolean {
  return PRODUCTION_HOSTS.includes(hostOf(siteUrl));
}

export function inboxDomainFor(siteUrl: string | undefined): string {
  return isProductionSite(siteUrl) ? INBOX_DOMAIN : INBOX_DOMAIN_STAGING;
}

const digits = (s: string) => s.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");

/** The test addresses and numbers of LEAD_TEST_RECIPIENTS (comma or space separated). */
export function testRecipients(env: FlagEnv): { emails: string[]; phones: string[] } {
  const parts = (env.LEAD_TEST_RECIPIENTS ?? "")
    .split(/[\s,;]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  return {
    emails: parts.filter((p) => p.includes("@")),
    phones: parts.filter((p) => !p.includes("@")).map(digits).filter((p) => p.length >= 10),
  };
}

export type RecipientVerdict =
  | { allowed: true }
  | { allowed: false; reason: "staging-recipient-not-allowed" };

/**
 * May this site send a client-facing email or text to this address or number? Production: yes.
 * Anywhere else: only when it is on the test list, compared whole (no wildcard, no domain match).
 */
export function clientRecipientAllowed(
  env: FlagEnv,
  siteUrl: string | undefined,
  to: { email?: string | null; phone?: string | null },
): RecipientVerdict {
  if (isProductionSite(siteUrl)) return { allowed: true };
  const list = testRecipients(env);
  const email = (to.email ?? "").trim().toLowerCase();
  const phone = digits(to.phone ?? "");
  if (email && list.emails.includes(email)) return { allowed: true };
  if (!email && phone && list.phones.includes(phone)) return { allowed: true };
  return { allowed: false, reason: "staging-recipient-not-allowed" };
}

export const STAGING_BLOCKED_MESSAGE =
  "Not sent: this is a test site, and it only sends to the test addresses in LEAD_TEST_RECIPIENTS.";
