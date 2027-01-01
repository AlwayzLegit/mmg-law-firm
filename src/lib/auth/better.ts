import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { nextCookies } from "better-auth/next-js";
import { z } from "zod";

import { clientIpFromHeaders } from "@/lib/client-ip";
import type { D1Like } from "@/lib/db/d1Client";
import { RESET_TICKET, consumeLink, issueLink, retireLinks } from "@/lib/auth/links";
import { BETTER_AUTH_COOKIE_PREFIX } from "@/lib/auth/session-cookies";

/**
 * Better Auth on Cloudflare D1 (OPS-365, part 3 of OPS-353). Only used when
 * AUTH_PROVIDER=better-auth (src/lib/auth/provider.ts); the Supabase path is
 * untouched. Same shape as The Look's authBetter.ts: bcrypt hashes, no
 * self sign-up, our own rate limits, sessions refused for anyone without an
 * admin_profiles row.
 *
 * Tables: migrations/d1/0002_auth.sql (auth_users, auth_sessions,
 * auth_accounts, auth_verifications). The user id is the Supabase auth user id,
 * so admin_profiles.user_id and every assigned_to / author_id stay valid.
 */

export const BETTER_AUTH_BASE_PATH = "/api/auth/ba";
export const SESSION_SECONDS = 8 * 60 * 60;
export const SESSION_REFRESH_SECONDS = 60 * 60;
/** How long a signed session cookie may be trusted without a database read. */
export const COOKIE_CACHE_SECONDS = 5 * 60;
export const BCRYPT_COST = 12;

export interface BetterAuthDeps {
  /** What Better Auth talks to: the D1 binding, or a node:sqlite DatabaseSync in tests. */
  database: unknown;
  /** The same database through the D1 statement API, for the few raw statements here. */
  db: D1Like;
  secret: string | undefined;
  baseURL?: string;
  secure: boolean;
  /** True when the request may go ahead. Fixed window set by the caller. */
  allow(key: string, limit: number): Promise<boolean>;
}

export function assertSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_PROVIDER=better-auth needs BETTER_AUTH_SECRET, at least 32 characters.");
  }
  return secret;
}

/** The shared rule (src/lib/client-ip.ts, MMG-21): Cloudflare's header, then the last forwarded hop. */
export function clientIp(headers: Headers | null | undefined): string {
  return clientIpFromHeaders(headers) ?? "unknown";
}

/** A user may open a session only if they have an admin_profiles row and are not banned. */
export async function mayHaveSession(db: D1Like, userId: string, now = new Date()): Promise<boolean> {
  const { results } = await db
    .prepare("SELECT (SELECT banned_until FROM auth_users WHERE id = ?) AS banned_until, (SELECT COUNT(*) FROM admin_profiles WHERE user_id = ?) AS profiles")
    .bind(userId, userId)
    .all<{ banned_until: string | null; profiles: number }>();
  const row = results[0];
  if (!row || Number(row.profiles) < 1) return false;
  if (row.banned_until && new Date(row.banned_until).getTime() > now.getTime()) return false;
  return true;
}

const NewPassword = z.string().min(10).max(72);

/** The parts of Better Auth's context that save a password. */
type PasswordContext = {
  password: { hash(password: string): Promise<string> };
  internalAdapter: {
    findCredentialAccount(userId: string): Promise<unknown>;
    updatePassword(userId: string, hash: string): Promise<unknown>;
    linkAccount(account: { userId: string; providerId: string; accountId: string; password: string }): Promise<unknown>;
    deleteUserSessions(userId: string): Promise<unknown>;
  };
};

/**
 * Store a user's password (a user with no credential account gets one), then end every session and
 * every unused link of that user (OWASP session management).
 */
async function storePassword(context: PasswordContext, db: D1Like, userId: string, password: string): Promise<void> {
  const hash = await context.password.hash(password);
  if (await context.internalAdapter.findCredentialAccount(userId)) {
    await context.internalAdapter.updatePassword(userId, hash);
  } else {
    await context.internalAdapter.linkAccount({ userId, providerId: "credential", accountId: userId, password: hash });
  }
  await context.internalAdapter.deleteUserSessions(userId);
  await retireLinks(db, userId);
}

/** Has this admin finished setting up (chosen a password, or been marked as signing in by emailed link)? */
async function isSetUp(db: D1Like, userId: string): Promise<boolean> {
  const { results } = await db
    .prepare("SELECT password_set FROM admin_profiles WHERE user_id = ?")
    .bind(userId)
    .all<{ password_set: number }>();
  return Number(results[0]?.password_set ?? 1) !== 0;
}

function mmgPlugin(deps: BetterAuthDeps) {
  return {
    id: "mmg-admin",
    endpoints: {
      /**
       * Redeem an invite, magic or sign-in link: the token is read once, a
       * session is created for its user and the session cookie is set. Server
       * only: it has no URL, /auth/callback calls it through auth.api. A reset
       * link opens no session, so this refuses it (openReset below).
       */
      verifyLink: createAuthEndpoint.serverOnly(
        { method: "POST", body: z.object({ token: z.string().min(20).max(200), type: z.enum(["invite", "magiclink", "signin"]) }) },
        async (ctx) => {
          const userId = await consumeLink(deps.db, { token: ctx.body.token, type: ctx.body.type });
          if (!userId) throw new APIError("UNAUTHORIZED", { message: "This link has expired or was already used." });
          const user = await ctx.context.internalAdapter.findUserById(userId);
          if (!user) throw new APIError("UNAUTHORIZED", { message: "This link has expired or was already used." });
          const session = await ctx.context.internalAdapter.createSession(user.id);
          if (!session) throw new APIError("UNAUTHORIZED", { message: "This account isn't authorized for the admin." });
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ userId: user.id });
        },
      ),

      /**
       * Exchange a reset link for a reset ticket. No session is opened: until a
       * new password is saved, the link gives access to nothing else.
       */
      openReset: createAuthEndpoint.serverOnly(
        { method: "POST", body: z.object({ token: z.string().min(20).max(200) }) },
        async (ctx) => {
          const userId = await consumeLink(deps.db, { token: ctx.body.token, type: "recovery" });
          if (!userId || !(await mayHaveSession(deps.db, userId))) {
            throw new APIError("UNAUTHORIZED", { message: "This link has expired or was already used." });
          }
          const { token } = await issueLink(deps.db, { userId, type: RESET_TICKET });
          return ctx.json({ userId, ticket: token });
        },
      ),

      /** Save a new password with a reset ticket. Ends every session; the admin signs in afterwards. */
      savePasswordFromReset: createAuthEndpoint.serverOnly(
        { method: "POST", body: z.object({ ticket: z.string().min(20).max(200), password: NewPassword }) },
        async (ctx) => {
          const userId = await consumeLink(deps.db, { token: ctx.body.ticket, type: RESET_TICKET });
          if (!userId || !(await mayHaveSession(deps.db, userId))) {
            throw new APIError("UNAUTHORIZED", { message: "This reset has expired. Ask for a new link." });
          }
          await storePassword(ctx.context, deps.db, userId, ctx.body.password);
          return ctx.json({ userId });
        },
      ),

      /**
       * Set the signed-in user's password: the first one after an invite, or a
       * change in Settings. A change needs the current password, so a browser
       * left open is not enough to take the account over (OWASP Authentication
       * cheat sheet). An admin who signs in by emailed link has no password to
       * give, so theirs goes through a reset link to their own mailbox instead.
       * Ends every session and gives this browser a new one.
       */
      setOwnPassword: createAuthEndpoint.serverOnly(
        {
          method: "POST",
          body: z.object({ password: NewPassword, currentPassword: z.string().max(200).optional() }),
          requireHeaders: true,
        },
        async (ctx) => {
          const current = await getSessionFromCtx(ctx, { disableCookieCache: true });
          if (!current) throw new APIError("UNAUTHORIZED", { message: "Not signed in." });
          const { user } = current;
          if (await isSetUp(deps.db, user.id)) {
            const account = await ctx.context.internalAdapter.findCredentialAccount(user.id);
            if (!account?.password) {
              throw new APIError("FORBIDDEN", {
                message: "You have no password yet. Use “Email me a link” to choose one.",
              });
            }
            if (!ctx.body.currentPassword) {
              throw new APIError("BAD_REQUEST", { message: "Enter your current password." });
            }
            if (!(await deps.allow(`pw-current:${user.id}`, 10))) {
              throw new APIError("TOO_MANY_REQUESTS", { message: "Too many tries. Try again in an hour." });
            }
            const right = await ctx.context.password.verify({
              hash: account.password,
              password: ctx.body.currentPassword,
            });
            if (!right) throw new APIError("BAD_REQUEST", { message: "Your current password isn't right." });
          }
          await storePassword(ctx.context, deps.db, user.id, ctx.body.password);
          const session = await ctx.context.internalAdapter.createSession(user.id);
          if (!session) throw new APIError("UNAUTHORIZED", { message: "This account isn't authorized for the admin." });
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ ok: true });
        },
      ),

      /** End every session of the signed-in user except this one. */
      signOutOthers: createAuthEndpoint.serverOnly({ method: "POST", requireHeaders: true }, async (ctx) => {
        const current = await getSessionFromCtx(ctx, { disableCookieCache: true });
        if (!current) throw new APIError("UNAUTHORIZED", { message: "Not signed in." });
        await deps.db
          .prepare("DELETE FROM auth_sessions WHERE user_id = ? AND token <> ?")
          .bind(current.user.id, current.session.token)
          .run();
        return ctx.json({ ok: true });
      }),
    },
  } satisfies BetterAuthPlugin;
}

export function buildBetterAuth(deps: BetterAuthDeps) {
  const secret = assertSecret(deps.secret);
  return betterAuth({
    secret,
    baseURL: deps.baseURL,
    basePath: BETTER_AUTH_BASE_PATH,
    database: deps.database as never,
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 10,
      maxPasswordLength: 72,
      password: {
        hash: async (password) => (await import("bcryptjs")).hash(password, BCRYPT_COST),
        verify: async ({ hash, password }) => (await import("bcryptjs")).compare(password, hash),
      },
    },
    user: {
      modelName: "auth_users",
      fields: {
        emailVerified: "email_verified",
        image: "image_url",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      additionalFields: {
        bannedUntil: { type: "string", fieldName: "banned_until", required: false, input: false },
      },
    },
    session: {
      modelName: "auth_sessions",
      expiresIn: SESSION_SECONDS,
      updateAge: SESSION_REFRESH_SECONDS,
      cookieCache: { enabled: true, maxAge: COOKIE_CACHE_SECONDS },
      fields: {
        userId: "user_id",
        expiresAt: "expires_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    account: {
      modelName: "auth_accounts",
      fields: {
        userId: "user_id",
        accountId: "account_id",
        providerId: "provider_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    verification: {
      modelName: "auth_verifications",
      fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
    },
    advanced: {
      cookiePrefix: BETTER_AUTH_COOKIE_PREFIX,
      useSecureCookies: deps.secure,
      database: { generateId: "uuid" },
    },
    // The site's own limiter is used below; Better Auth's is per isolate on Workers.
    rateLimit: { enabled: false },
    databaseHooks: {
      session: {
        create: {
          // No session for a user without an admin_profiles row or while banned.
          before: async (session) => {
            if (!(await mayHaveSession(deps.db, session.userId))) return false;
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-in/email") return;
        const email = String((ctx.body as { email?: unknown } | undefined)?.email ?? "").toLowerCase().trim();
        const ip = clientIp(ctx.headers);
        const [byEmail, byIp] = await Promise.all([deps.allow(`login:${email}`, 10), deps.allow(`login-ip:${ip}`, 30)]);
        if (!byEmail || !byIp) {
          throw new APIError("TOO_MANY_REQUESTS", { message: "Too many sign-in attempts. Try again later." });
        }
      }),
    },
    plugins: [mmgPlugin(deps), nextCookies()],
  });
}

export type BetterAuthInstance = ReturnType<typeof buildBetterAuth>;

async function workerEnv(): Promise<{ DB?: D1Like }> {
  const { getCloudflareContext } = await import("@opennextjs/cloudflare");
  const { env } = await getCloudflareContext({ async: true });
  return env as unknown as { DB?: D1Like };
}

let cached: { db: D1Like; auth: BetterAuthInstance } | null = null;

/** One instance per D1 binding (a binding is stable within an isolate). */
export async function getBetterAuth(): Promise<{ auth: BetterAuthInstance; db: D1Like }> {
  if (process.env.DATA_PROVIDER !== "d1") {
    throw new Error("AUTH_PROVIDER=better-auth needs DATA_PROVIDER=d1: the admin gate reads admin_profiles from D1.");
  }
  const db = (await workerEnv()).DB;
  if (!db) throw new Error("AUTH_PROVIDER=better-auth needs the D1 binding DB (see wrangler.jsonc).");
  if (!cached || cached.db !== db) {
    const { checkRateLimit } = await import("@/lib/rate-limit");
    cached = {
      db,
      auth: buildBetterAuth({
        database: db,
        db,
        secret: process.env.BETTER_AUTH_SECRET,
        baseURL: process.env.BETTER_AUTH_URL || process.env.NEXT_PUBLIC_SITE_URL,
        secure: process.env.NODE_ENV === "production",
        allow: async (key, limit) => (await checkRateLimit(key, limit)).allowed,
      }),
    };
  }
  return { auth: cached.auth, db };
}
