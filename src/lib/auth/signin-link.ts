import type { D1Like } from "@/lib/db/d1Client";
import { FIRM } from "@/lib/constants";
import { LINK_TTL_SECONDS, issueLink, type LinkType } from "@/lib/auth/links";

/**
 * "Email me a sign-in link" for admins (OPS-813). One-time, 15 minutes, only the
 * newest link of a user works (src/lib/auth/links.ts, type signin). Standards:
 * NIST SP 800-63B (short lived, single use) and the OWASP Forgot Password cheat
 * sheet (a neutral answer, no account enumeration, limits, an audit trail).
 *
 * This file holds the parts that need no request scope, so the unit tests and
 * the staging selftest run the same code the form runs.
 */

export const SIGNIN_LINK_MINUTES = LINK_TTL_SECONDS.signin / 60;

/** Where a sign-in link for this address is mailed, or null when it is mailed nowhere. */
export function signInRecipient(
  email: string,
  env: { WORKER_MAIL_ADDRESS?: string; WORKER_MAIL_FORWARD_TO?: string },
): string | null {
  const address = email.trim().toLowerCase();
  const worker = (env.WORKER_MAIL_ADDRESS ?? "").trim().toLowerCase();
  if (!worker || address !== worker) return address;
  // The worker mailbox does not exist: its link goes to the forward address, or nowhere.
  const forward = (env.WORKER_MAIL_FORWARD_TO ?? "").trim().toLowerCase();
  return forward || null;
}

/** The user id behind an admin address that may open a session, else null. */
export async function findSignInUser(
  db: D1Like,
  email: string,
  now = new Date(),
): Promise<string | null> {
  const { results } = await db
    .prepare(
      "SELECT u.id AS id FROM auth_users u JOIN admin_profiles p ON p.user_id = u.id WHERE u.email = ?",
    )
    .bind(email.trim().toLowerCase())
    .all<{ id: string }>();
  const id = results[0]?.id;
  if (!id) return null;
  // Loaded here, not at the top, so a page that only needs the mail text never bundles Better Auth.
  const { mayHaveSession } = await import("@/lib/auth/better");
  return (await mayHaveSession(db, id, now)) ? id : null;
}

export function signInEmail(url: string): { subject: string; html: string } {
  return {
    subject: `Your ${FIRM.legalName} admin sign-in link`,
    html: `
      <div style="font-family: ui-sans-serif, system-ui, sans-serif; max-width: 520px; margin: 0 auto; color: #1a1a1a;">
        <h2 style="margin: 0 0 12px;">Sign in to the admin</h2>
        <p style="font-size: 14px; line-height: 1.6; color: #444;">
          We received a request to sign in to the ${FIRM.legalName} admin with
          an emailed link. Click the button to sign in. The link works once and
          expires in ${SIGNIN_LINK_MINUTES} minutes.
        </p>
        <p style="margin: 24px 0;">
          <a href="${url}" style="display: inline-block; background: #2b46d8; color: #fff; text-decoration: none; padding: 12px 22px; border-radius: 8px; font-weight: 600; font-size: 14px;">
            Sign in
          </a>
        </p>
        <p style="font-size: 12px; line-height: 1.6; color: #888;">
          If you didn't request this, you can ignore this email. Nobody can
          sign in without this link.
        </p>
        <hr style="margin: 24px 0; border: none; border-top: 1px solid #eee;" />
        <p style="font-size: 12px; color: #aaa;">${FIRM.legalName}</p>
      </div>
    `,
  };
}

export type SignInMailer = (mail: {
  to: string;
  subject: string;
  html: string;
}) => Promise<{ ok: boolean }>;

export type SignInRequestResult = {
  /** The admin the link was made for, or null for an address that is not an admin. */
  userId: string | null;
  /** The mailbox the link was sent to, or null when nothing was sent. */
  sentTo: string | null;
};

/**
 * Make a link for an admin address and mail it. Never throws for an unknown
 * address; the caller answers the same way whatever this returns. `buildUrl`
 * turns the token into the /auth/callback link.
 */
export async function requestSignInLinkWith(
  deps: {
    db: D1Like;
    mail: SignInMailer;
    buildUrl: (token: string) => string;
    env: { WORKER_MAIL_ADDRESS?: string; WORKER_MAIL_FORWARD_TO?: string };
    now?: Date;
  },
  email: string,
): Promise<SignInRequestResult> {
  const userId = await findSignInUser(deps.db, email, deps.now);
  if (!userId) return { userId: null, sentTo: null };
  const to = signInRecipient(email, deps.env);
  // No recipient: do not make a link at all, so nothing waits to be guessed.
  if (!to) return { userId, sentTo: null };
  const { token } = await issueLink(deps.db, {
    userId,
    type: "signin",
    now: deps.now,
  });
  const sent = await deps.mail({ to, ...signInEmail(deps.buildUrl(token)) });
  return { userId, sentTo: sent.ok ? to : null };
}

export type SignInAuditEntry = {
  actor_id: string;
  entity: "admin_profiles";
  entity_id: string;
  action:
    | "signin_link_requested"
    | "signin_link_used"
    | "reset_link_requested"
    | "reset_link_used"
    | "invite_link_used";
  diff: Record<string, unknown>;
};

/**
 * The audit row for a request for a sign-in or reset link. Never holds the link or the token, and
 * there is none for an address that is not an admin.
 */
export function signInRequestAudit(
  email: string,
  res: SignInRequestResult,
  action: "signin_link_requested" | "reset_link_requested" = "signin_link_requested",
): SignInAuditEntry | null {
  if (!res.userId) return null;
  return {
    actor_id: res.userId,
    entity: "admin_profiles",
    entity_id: res.userId,
    action,
    diff: {
      method: "link",
      sent: Boolean(res.sentTo),
      forwarded: Boolean(
        res.sentTo && res.sentTo !== email.trim().toLowerCase(),
      ),
    },
  };
}

/** The audit row for a used link: a sign-in, a reset, or an invite (a resent one is a magic link). */
export function linkUsedAudit(
  userId: string,
  type: LinkType,
): SignInAuditEntry {
  return {
    actor_id: userId,
    entity: "admin_profiles",
    entity_id: userId,
    action:
      type === "signin"
        ? "signin_link_used"
        : type === "recovery"
          ? "reset_link_used"
          : "invite_link_used",
    diff: { method: "link" },
  };
}
