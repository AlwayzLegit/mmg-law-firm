import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  INVITE_TTL_HOURS,
  LINK_TTL_SECONDS,
  consumeLink,
  issueLink,
} from "@/lib/auth/links";
import { inviteLifetimeText } from "@/lib/auth/invite-ttl";
import {
  findSignInUser,
  requestSignInLinkWith,
  signInEmail,
  signInRecipient,
  signInRequestAudit,
  linkUsedAudit,
} from "@/lib/auth/signin-link";
import {
  runSignInLinkSelftest,
  signInSelftestLine,
} from "@/lib/auth/signin-selftest";
import { nodeD1 } from "@/test/node-d1";

const ROOT = join(__dirname, "../../..");
const OWNER = "11111111-1111-4111-8111-111111111111";
const STAFF = "22222222-2222-4222-8222-222222222222";
const NO_PROFILE = "33333333-3333-4333-8333-333333333333";
const BANNED = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-24T20:00:00.000Z");
const WORKER = "claude@mmg-lawfirm.com";
const FORWARD = "forward@example.test";
const ENV = { WORKER_MAIL_ADDRESS: WORKER, WORKER_MAIL_FORWARD_TO: FORWARD };

let raw: DatabaseSync;
const db = () => nodeD1(raw);

function schema(): DatabaseSync {
  const d = new DatabaseSync(":memory:");
  d.exec(readFileSync(join(ROOT, "migrations/d1/0001_schema.sql"), "utf8"));
  d.exec(readFileSync(join(ROOT, "migrations/d1/0002_auth.sql"), "utf8"));
  return d;
}

beforeEach(() => {
  raw = schema();
  const user = (id: string, email: string, banned: string | null = null) =>
    raw
      .prepare(
        "INSERT INTO auth_users (id, email, name, email_verified, banned_until) VALUES (?, ?, 'n', 1, ?)",
      )
      .run(id, email, banned);
  user(OWNER, "owner@mmg.test");
  user(STAFF, "staff@mmg.test");
  user(NO_PROFILE, "visitor@mmg.test");
  user(BANNED, "banned@mmg.test", "2099-01-01T00:00:00Z");
  for (const [id, role] of [
    [OWNER, "owner"],
    [STAFF, "staff"],
    [BANNED, "staff"],
  ]) {
    raw
      .prepare(
        "INSERT INTO admin_profiles (user_id, role, full_name, password_set) VALUES (?, ?, 'n', 1)",
      )
      .run(id, role);
  }
});

function capture() {
  const mails: { to: string; subject: string; html: string }[] = [];
  const mail = async (m: { to: string; subject: string; html: string }) => {
    mails.push(m);
    return { ok: true };
  };
  return { mails, mail };
}

const buildUrl = (token: string) =>
  `https://site.test/auth/callback?token=${encodeURIComponent(token)}&type=signin&next=%2Fadmin`;
const tokenIn = (html: string) =>
  decodeURIComponent(/[?&]token=([^&"]+)/.exec(html)![1]);

describe("the signin link type", () => {
  it("lives 15 minutes, and the invite text says 72 hours on Better Auth", () => {
    expect(LINK_TTL_SECONDS.signin).toBe(15 * 60);
    expect(INVITE_TTL_HOURS).toBe(72);
    expect(inviteLifetimeText(true)).toBe("72 hours");
    expect(inviteLifetimeText(false)).toBe("one hour");
  });

  it("is refused after 15 minutes and works once", async () => {
    const link = await issueLink(db(), {
      userId: OWNER,
      type: "signin",
      now: NOW,
    });
    expect(link.expiresAt).toBe("2026-12-24T20:15:00.000Z");
    expect(
      await consumeLink(db(), {
        token: link.token,
        type: "signin",
        now: new Date("2026-12-24T20:15:01.000Z"),
      }),
    ).toBeNull();
    const again = await issueLink(db(), {
      userId: OWNER,
      type: "signin",
      now: NOW,
    });
    expect(
      await consumeLink(db(), {
        token: again.token,
        type: "signin",
        now: new Date("2026-12-24T20:14:00.000Z"),
      }),
    ).toBe(OWNER);
    expect(
      await consumeLink(db(), { token: again.token, type: "signin", now: NOW }),
    ).toBeNull();
  });

  it("is its own family: a new sign-in link retires only the older sign-in link", async () => {
    const invite = await issueLink(db(), {
      userId: OWNER,
      type: "invite",
      now: NOW,
    });
    const recovery = await issueLink(db(), {
      userId: OWNER,
      type: "recovery",
      now: NOW,
    });
    const first = await issueLink(db(), {
      userId: OWNER,
      type: "signin",
      now: NOW,
    });
    const second = await issueLink(db(), {
      userId: OWNER,
      type: "signin",
      now: NOW,
    });
    expect(
      await consumeLink(db(), { token: first.token, type: "signin", now: NOW }),
    ).toBeNull();
    expect(
      await consumeLink(db(), {
        token: second.token,
        type: "signin",
        now: NOW,
      }),
    ).toBe(OWNER);
    // The invite and the reset link are untouched by sign-in links, and the reverse.
    expect(
      await consumeLink(db(), {
        token: invite.token,
        type: "invite",
        now: NOW,
      }),
    ).toBe(OWNER);
    expect(
      await consumeLink(db(), {
        token: recovery.token,
        type: "recovery",
        now: NOW,
      }),
    ).toBe(OWNER);
    const third = await issueLink(db(), {
      userId: OWNER,
      type: "signin",
      now: NOW,
    });
    await issueLink(db(), { userId: OWNER, type: "invite", now: NOW });
    await issueLink(db(), { userId: OWNER, type: "recovery", now: NOW });
    expect(
      await consumeLink(db(), { token: third.token, type: "signin", now: NOW }),
    ).toBe(OWNER);
  });

  it("is not read as another type", async () => {
    const { token } = await issueLink(db(), {
      userId: OWNER,
      type: "signin",
      now: NOW,
    });
    expect(
      await consumeLink(db(), { token, type: "magiclink", now: NOW }),
    ).toBeNull();
    expect(
      await consumeLink(db(), { token, type: "recovery", now: NOW }),
    ).toBeNull();
  });
});

describe("who may ask for a link, and where it goes", () => {
  it("finds an admin by address, in any case, and nobody else", async () => {
    expect(await findSignInUser(db(), " Owner@MMG.test ", NOW)).toBe(OWNER);
    expect(await findSignInUser(db(), "visitor@mmg.test", NOW)).toBeNull();
    expect(await findSignInUser(db(), "banned@mmg.test", NOW)).toBeNull();
    expect(await findSignInUser(db(), "nobody@mmg.test", NOW)).toBeNull();
  });

  it("mails an address to itself, and the worker address to the forward address", () => {
    expect(signInRecipient("Staff@MMG.test", ENV)).toBe("staff@mmg.test");
    expect(signInRecipient("CLAUDE@mmg-lawfirm.com", ENV)).toBe(FORWARD);
    expect(signInRecipient(WORKER, { WORKER_MAIL_ADDRESS: WORKER })).toBeNull();
    expect(
      signInRecipient(WORKER, {
        WORKER_MAIL_ADDRESS: WORKER,
        WORKER_MAIL_FORWARD_TO: "  ",
      }),
    ).toBeNull();
    // No worker address set: every address is mailed to itself.
    expect(signInRecipient(WORKER, {})).toBe(WORKER);
  });

  it("builds a mail that says 15 minutes and holds one button", () => {
    const m = signInEmail("https://site.test/x");
    expect(m.subject).toContain("admin sign-in link");
    expect(m.html).toContain("expires in 15 minutes");
    expect(m.html).toContain('href="https://site.test/x"');
  });
});

describe("requestSignInLinkWith", () => {
  it("sends nothing for an unknown address, a visitor without a profile and a banned admin", async () => {
    const { mails, mail } = capture();
    for (const email of [
      "nobody@mmg.test",
      "visitor@mmg.test",
      "banned@mmg.test",
    ]) {
      const res = await requestSignInLinkWith(
        { db: db(), mail, buildUrl, env: ENV, now: NOW },
        email,
      );
      expect(res).toEqual({ userId: null, sentTo: null });
    }
    expect(mails).toHaveLength(0);
    expect(
      (
        raw.prepare("SELECT COUNT(*) AS n FROM auth_verifications").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
  });

  it("mails a staff admin one link that signs in once", async () => {
    const { mails, mail } = capture();
    const res = await requestSignInLinkWith(
      { db: db(), mail, buildUrl, env: ENV, now: NOW },
      "staff@mmg.test",
    );
    expect(res).toEqual({ userId: STAFF, sentTo: "staff@mmg.test" });
    expect(mails).toHaveLength(1);
    const token = tokenIn(mails[0].html);
    expect(await consumeLink(db(), { token, type: "signin", now: NOW })).toBe(
      STAFF,
    );
    expect(
      await consumeLink(db(), { token, type: "signin", now: NOW }),
    ).toBeNull();
  });

  it("only the newest of two links works", async () => {
    const { mails, mail } = capture();
    const deps = { db: db(), mail, buildUrl, env: ENV, now: NOW };
    await requestSignInLinkWith(deps, "staff@mmg.test");
    await requestSignInLinkWith(deps, "staff@mmg.test");
    expect(
      await consumeLink(db(), {
        token: tokenIn(mails[0].html),
        type: "signin",
        now: NOW,
      }),
    ).toBeNull();
    expect(
      await consumeLink(db(), {
        token: tokenIn(mails[1].html),
        type: "signin",
        now: NOW,
      }),
    ).toBe(STAFF);
  });

  it("sends the worker account's link to the forward address, and makes no link when none is set", async () => {
    raw
      .prepare(
        "INSERT INTO auth_users (id, email, name, email_verified) VALUES ('55555555-5555-4555-8555-555555555555', ?, 'Claude', 1)",
      )
      .run(WORKER);
    raw
      .prepare(
        "INSERT INTO admin_profiles (user_id, role, full_name, password_set) VALUES ('55555555-5555-4555-8555-555555555555', 'owner', 'Claude', 1)",
      )
      .run();
    const a = capture();
    const sent = await requestSignInLinkWith(
      { db: db(), mail: a.mail, buildUrl, env: ENV, now: NOW },
      WORKER,
    );
    expect(sent.sentTo).toBe(FORWARD);
    expect(a.mails.map((m) => m.to)).toEqual([FORWARD]);

    const b = capture();
    const none = await requestSignInLinkWith(
      {
        db: db(),
        mail: b.mail,
        buildUrl,
        env: { WORKER_MAIL_ADDRESS: WORKER },
        now: NOW,
      },
      WORKER,
    );
    expect(none).toEqual({
      userId: "55555555-5555-4555-8555-555555555555",
      sentTo: null,
    });
    expect(b.mails).toHaveLength(0);
    // Only the first request's link exists: the second made none.
    expect(
      (
        raw.prepare("SELECT COUNT(*) AS n FROM auth_verifications").get() as {
          n: number;
        }
      ).n,
    ).toBe(1);
  });

  it("answers the same when the mail fails", async () => {
    const res = await requestSignInLinkWith(
      {
        db: db(),
        mail: async () => ({ ok: false }),
        buildUrl,
        env: ENV,
        now: NOW,
      },
      "staff@mmg.test",
    );
    expect(res).toEqual({ userId: STAFF, sentTo: null });
  });
});

describe("audit rows", () => {
  it("name the admin and the method, and never a link", () => {
    const req = signInRequestAudit("Staff@mmg.test", {
      userId: STAFF,
      sentTo: "staff@mmg.test",
    });
    expect(req).toMatchObject({
      actor_id: STAFF,
      entity: "admin_profiles",
      action: "signin_link_requested",
      diff: { method: "link", sent: true, forwarded: false },
    });
    expect(
      signInRequestAudit(WORKER, { userId: STAFF, sentTo: FORWARD })?.diff,
    ).toMatchObject({ forwarded: true });
    expect(
      signInRequestAudit("nobody@mmg.test", { userId: null, sentTo: null }),
    ).toBeNull();
    expect(linkUsedAudit(STAFF, "signin")).toMatchObject({
      action: "signin_link_used",
      diff: { method: "link" },
    });
    expect(JSON.stringify([req, linkUsedAudit(STAFF, "signin")])).not.toMatch(
      /token|http/i,
    );
  });

  it("names a reset request and each kind of used link, and nothing for an address that is no admin", () => {
    expect(
      signInRequestAudit("staff@mmg.test", { userId: STAFF, sentTo: "staff@mmg.test" }, "reset_link_requested"),
    ).toMatchObject({ actor_id: STAFF, action: "reset_link_requested", diff: { sent: true, forwarded: false } });
    expect(
      signInRequestAudit("nobody@mmg.test", { userId: null, sentTo: null }, "reset_link_requested"),
    ).toBeNull();
    expect(linkUsedAudit(STAFF, "recovery").action).toBe("reset_link_used");
    expect(linkUsedAudit(STAFF, "invite").action).toBe("invite_link_used");
    expect(linkUsedAudit(STAFF, "magiclink").action).toBe("invite_link_used");
  });
});

describe("docs/d1-steps/OPS-813.md", () => {
  it("creates an owner who can ask for a link, has no password and is not sent to onboarding", async () => {
    const doc = readFileSync(join(ROOT, "docs/d1-steps/OPS-813.md"), "utf8");
    const sql = /```sql\n([\s\S]*?)```/.exec(doc)![1];
    const statements = sql
      .split(/;\s*\n/)
      .map((x) => x.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(3);
    expect(statements.filter((x) => /^INSERT/i.test(x))).toHaveLength(2);
    for (const st of statements) raw.exec(st.endsWith(";") ? st : `${st};`);
    // Run again: nothing changes (each insert is safe to repeat).
    for (const st of statements) raw.exec(st.endsWith(";") ? st : `${st};`);

    const profile = raw
      .prepare(
        "SELECT role, password_set, full_name FROM admin_profiles WHERE user_id = (SELECT id FROM auth_users WHERE email = ?)",
      )
      .get(WORKER) as { role: string; password_set: number; full_name: string };
    expect(profile).toMatchObject({
      role: "owner",
      password_set: 1,
      full_name: "Claude",
    });
    expect(
      (
        raw.prepare("SELECT COUNT(*) AS n FROM auth_accounts").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    expect(
      (
        raw.prepare("SELECT COUNT(*) AS n FROM auth_verifications").get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    expect(
      (
        raw
          .prepare("SELECT COUNT(*) AS n FROM auth_users WHERE email = ?")
          .get(WORKER) as { n: number }
      ).n,
    ).toBe(1);

    const { mails, mail } = capture();
    const res = await requestSignInLinkWith(
      { db: db(), mail, buildUrl, env: ENV, now: NOW },
      WORKER,
    );
    expect(res.sentTo).toBe(FORWARD);
    expect(mails[0].to).toBe(FORWARD);
  });
});

describe("the staging selftest", () => {
  it("passes against the real schema, says yes to every part and leaves no row behind", async () => {
    const before = [
      "auth_users",
      "admin_profiles",
      "auth_verifications",
      "auth_sessions",
      "audit_log",
    ].map(
      (t) =>
        (raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number })
          .n,
    );
    const sessions: string[] = [];
    const out = await runSignInLinkSelftest({
      db: db(),
      createSession: async (userId) => {
        sessions.push(userId);
        return true;
      },
      now: NOW,
    });
    expect(out).toEqual({
      ok: true,
      neutral: true,
      forward: true,
      signedIn: true,
      reuseRefused: true,
      olderRefused: true,
      expiredRefused: true,
      noOnboarding: true,
      audited: true,
    });
    expect(sessions).toHaveLength(1);
    expect(signInSelftestLine(out)).toBe(
      "sign-in link selftest: neutral yes, forward yes, signed in yes, reuse refused yes, older refused yes, expired refused yes, no onboarding yes, audited yes",
    );
    const after = [
      "auth_users",
      "admin_profiles",
      "auth_verifications",
      "auth_sessions",
      "audit_log",
    ].map(
      (t) =>
        (raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number })
          .n,
    );
    expect(after).toEqual(before);
  });

  it("says no to signed in when no session can be made, and names the failing part", async () => {
    const out = await runSignInLinkSelftest({
      db: db(),
      createSession: async () => false,
      now: NOW,
    });
    expect(out.ok).toBe(false);
    expect(out.signedIn).toBe(false);
    expect(signInSelftestLine(out)).toContain("signed in no");
    expect(signInSelftestLine(out)).toContain("neutral yes");
  });
});
