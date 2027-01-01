import type { D1Like } from "@/lib/db/d1Client";
import { consumeLink, issueLink } from "@/lib/auth/links";
import {
  requestSignInLinkWith,
  linkUsedAudit,
  signInRequestAudit,
  type SignInAuditEntry,
  type SignInMailer,
} from "@/lib/auth/signin-link";

/**
 * The staging rehearsal of "Email me a sign-in link" (OPS-813). Two made-up staff admins (no password,
 * password_set 1) and a mailer that only captures: nothing is sent to anyone and no real account is
 * read. It runs the same code the form runs and answers yes or no per part, never a link or a token.
 * Every row it makes is deleted at the end.
 */

export type SignInSelftest = {
  ok: boolean;
  neutral: boolean;
  forward: boolean;
  signedIn: boolean;
  reuseRefused: boolean;
  olderRefused: boolean;
  expiredRefused: boolean;
  noOnboarding: boolean;
  audited: boolean;
};

const hex = () => crypto.randomUUID().replace(/-/g, "").slice(0, 8);

function tokenOf(html: string): string | null {
  const m = /[?&]token=([^&"]+)/.exec(html);
  return m ? decodeURIComponent(m[1]) : null;
}

export async function runSignInLinkSelftest(deps: {
  db: D1Like;
  /** Open a session for this user the way the callback does; true when one was made. */
  createSession: (userId: string) => Promise<boolean>;
  now?: Date;
}): Promise<SignInSelftest> {
  const { db } = deps;
  const now = deps.now ?? new Date();
  const tag = hex();
  const qa = { id: crypto.randomUUID(), email: `link-qa-${tag}@example.com` };
  const worker = {
    id: crypto.randomUUID(),
    email: `link-worker-${tag}@example.com`,
  };
  const forwardTo = `link-forward-${tag}@example.com`;
  const unknown = `link-nobody-${tag}@example.com`;
  const out: SignInSelftest = {
    ok: false,
    neutral: false,
    forward: false,
    signedIn: false,
    reuseRefused: false,
    olderRefused: false,
    expiredRefused: false,
    noOnboarding: false,
    audited: false,
  };

  const mails: { to: string; html: string }[] = [];
  const mail: SignInMailer = async (m) => {
    mails.push({ to: m.to, html: m.html });
    return { ok: true };
  };
  const env = {
    WORKER_MAIL_ADDRESS: worker.email,
    WORKER_MAIL_FORWARD_TO: forwardTo,
  };
  const request = (email: string, at = now) =>
    requestSignInLinkWith(
      {
        db,
        mail,
        env,
        now: at,
        buildUrl: (token) =>
          `https://selftest.invalid/auth/callback?token=${token}&type=signin`,
      },
      email,
    );

  try {
    for (const u of [qa, worker]) {
      await db
        .prepare(
          "INSERT INTO auth_users (id, email, name, email_verified) VALUES (?, ?, 'Link selftest', 1)",
        )
        .bind(u.id, u.email)
        .run();
      await db
        .prepare(
          "INSERT INTO admin_profiles (user_id, role, full_name, password_set) VALUES (?, 'staff', 'Link selftest', 1)",
        )
        .bind(u.id)
        .run();
    }

    // An address that is not an admin: the same answer, nothing sent.
    const nobody = await request(unknown);
    out.neutral =
      nobody.userId === null && nobody.sentTo === null && mails.length === 0;

    // An admin gets one mail, to its own address.
    const first = await request(qa.email);
    const own =
      mails.length === 1 &&
      mails[0].to === qa.email &&
      first.sentTo === qa.email;

    // The worker address goes to the forward address, never to itself.
    const before = mails.length;
    const viaWorker = await request(worker.email);
    out.forward =
      own &&
      mails.length === before + 1 &&
      mails[before].to === forwardTo &&
      viaWorker.sentTo === forwardTo;

    // A second link retires the first.
    const second = await request(qa.email);
    const firstToken = tokenOf(mails[0].html);
    const secondToken = tokenOf(mails[mails.length - 1].html);
    out.olderRefused =
      Boolean(second.userId) &&
      Boolean(firstToken) &&
      Boolean(secondToken) &&
      (await consumeLink(db, { token: firstToken!, type: "signin", now })) ===
        null;

    // The newest link signs in once, and not twice.
    const used = secondToken
      ? await consumeLink(db, { token: secondToken, type: "signin", now })
      : null;
    out.signedIn = used === qa.id && (await deps.createSession(used));
    out.reuseRefused =
      Boolean(secondToken) &&
      (await consumeLink(db, { token: secondToken!, type: "signin", now })) ===
        null;

    // A link older than 15 minutes is refused.
    const old = new Date(now.getTime() - 16 * 60 * 1000);
    const stale = await issueLink(db, {
      userId: qa.id,
      type: "signin",
      now: old,
    });
    out.expiredRefused =
      (await consumeLink(db, { token: stale.token, type: "signin", now })) ===
      null;

    // No onboarding page: the rule in requireAdmin sends only a profile with password_set 0 there.
    const { results } = await db
      .prepare("SELECT password_set FROM admin_profiles WHERE user_id = ?")
      .bind(qa.id)
      .all<{ password_set: number }>();
    out.noOnboarding = Number(results[0]?.password_set) === 1;

    // The audit rows the code builds fit the audit_log table, and hold neither a link nor a token.
    const entries: SignInAuditEntry[] = [
      signInRequestAudit(qa.email, first),
      linkUsedAudit(qa.id, "signin"),
    ].filter((e): e is SignInAuditEntry => e !== null);
    for (const e of entries) {
      await db
        .prepare(
          "INSERT INTO audit_log (actor_id, entity, entity_id, action, diff) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(
          e.actor_id,
          e.entity,
          e.entity_id,
          e.action,
          JSON.stringify(e.diff),
        )
        .run();
    }
    const rows = await db
      .prepare("SELECT diff FROM audit_log WHERE actor_id = ?")
      .bind(qa.id)
      .all<{ diff: string }>();
    out.audited =
      entries.length === 2 &&
      rows.results.length === 2 &&
      !rows.results.some((r) => /token|http/i.test(r.diff));

    out.ok = Object.entries(out).every(([k, v]) => k === "ok" || v === true);
    return out;
  } finally {
    for (const u of [qa, worker]) {
      for (const sql of [
        "DELETE FROM auth_verifications WHERE value = ?",
        "DELETE FROM auth_sessions WHERE user_id = ?",
        "DELETE FROM audit_log WHERE actor_id = ?",
        "DELETE FROM admin_profiles WHERE user_id = ?",
        "DELETE FROM auth_users WHERE id = ?",
      ]) {
        try {
          await db.prepare(sql).bind(u.id).run();
        } catch {
          // a leftover made-up row is harmless: its address is on example.com
        }
      }
    }
  }
}

/** The one line the deploy check prints. */
export function signInSelftestLine(r: SignInSelftest): string {
  const yn = (v: boolean) => (v ? "yes" : "no");
  return `sign-in link selftest: neutral ${yn(r.neutral)}, forward ${yn(r.forward)}, signed in ${yn(r.signedIn)}, reuse refused ${yn(r.reuseRefused)}, older refused ${yn(r.olderRefused)}, expired refused ${yn(r.expiredRefused)}, no onboarding ${yn(r.noOnboarding)}, audited ${yn(r.audited)}`;
}
