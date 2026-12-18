import type { SupabaseClient } from "@supabase/supabase-js";
import * as React from "react";

import { createD1DataClient, type D1DataClient, type D1Like } from "./d1Client";
import { httpD1FromEnv } from "./d1Http";
import type { Caller, Role } from "./policies";

/**
 * Data provider switch (OPS-362, part 1 of OPS-353).
 *
 *   DATA_PROVIDER unset or anything but "d1"   Supabase Postgres. The clients
 *       the callers get are the exact objects supabase-js built; this file
 *       adds nothing in front of them. This is production and staging today.
 *   DATA_PROVIDER=d1   `.from()` and `.rpc()` go to the Worker's D1 binding
 *       DB through the ported client (./d1Client.ts, same query API). Every
 *       other property (`.auth`, `.storage`, ...) still goes to Supabase, which
 *       sign-in and file storage keep using until their own parts.
 *
 * Row-level security: D1 has none, so in D1 mode the client applies the policy
 * map (./policies.ts, OPS-404, ported from the 53 Postgres policies in force)
 * for the caller each client stands for: getServiceSupabase() is the service
 * role (no policy), getServerSupabase() the signed-in admin (the role of the
 * session user's admin_profiles row), getStaticSupabase() the anon key.
 *
 * What D1 mode does NOT have yet, so nothing may set it before the rest of
 * OPS-353 lands: the seed rows and the data copy. The Postgres functions run in
 * code (./d1Rpcs.ts, OPS-364); the policy helpers is_admin, is_owner and
 * is_editor are the role checks of the policy map, not rpc() calls (rpc() still
 * answers PGRST202 for them). Since OPS-467 the staging environment of
 * wrangler.jsonc names a D1 database (mmg-law-staging) and sets the variable;
 * production names none, so with the variable set and no binding every query comes
 * back as an error, loudly.
 */
export type DataProvider = "supabase" | "d1";

export function dataProvider(): DataProvider {
  return process.env.DATA_PROVIDER === "d1" ? "d1" : "supabase";
}

// OPS-467: while `next build` prerenders pages there is no Cloudflare request
// context, so no DB binding. The deploy job then sets the four BUILD_D1_*
// variables (the staging database, from the job's own Cloudflare secrets) and the
// build reads that database through a read-only client over the D1 HTTP API
// (./d1Http.ts). Outside a build, or without the four variables, nothing changes.
let buildClient: D1Like | null | undefined;

function buildTimeD1(): D1Like | null {
  if (process.env.NEXT_PHASE !== "phase-production-build") return null;
  if (buildClient === undefined) buildClient = httpD1FromEnv(process.env);
  return buildClient;
}

async function d1Binding(): Promise<D1Like> {
  const forBuild = buildTimeD1();
  if (forBuild) return forBuild;
  const { getCloudflareContext } = await import("@opennextjs/cloudflare");
  const { env } = await getCloudflareContext({ async: true });
  const db = (env as unknown as { DB?: D1Like }).DB;
  if (!db) throw new Error("DATA_PROVIDER=d1 needs the D1 binding DB (see wrangler.jsonc).");
  return db;
}

/** Whose rights a client has: the service role, the signed-in admin, or the anon key. */
export type DataAccess = "service" | "session" | "anon";

let shared: D1DataClient | null = null;

/** The service client: no row-level policy (what getServiceSupabase() hands out). */
export function getD1Data(): D1DataClient {
  shared ??= createD1DataClient(d1Binding);
  return shared;
}

const ANON: Caller = { kind: "anon" };

// React's cache() dedupes the lookup inside one render; outside a render (a
// route handler, a server action) it just runs. Guarded because only some
// builds of react export it.
const perRequest = <A extends unknown[], R>(fn: (...a: A) => Promise<R>): ((...a: A) => Promise<R>) => {
  const c = (React as unknown as { cache?: typeof fn extends never ? never : (f: typeof fn) => typeof fn }).cache;
  return typeof c === "function" ? c(fn) : fn;
};

/**
 * The caller behind getServerSupabase(): the session user (src/lib/auth/session.ts,
 * Supabase Auth or Better Auth) with the role of their admin_profiles row, read
 * through the service client. No session, or a failure reading it, is anon:
 * the safe side, never admin.
 */
export const resolveSessionCaller = perRequest(async (): Promise<Caller> => {
  try {
    const { getSessionUser } = await import("@/lib/auth/session");
    const user = await getSessionUser();
    if (!user) return ANON;
    const { data, error } = await getD1Data()
      .from<{ role: string } | null>("admin_profiles")
      .select("role")
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) return ANON;
    const role = data?.role;
    return { kind: "user", userId: user.id, role: role === "owner" || role === "staff" || role === "intake" ? (role as Role) : null };
  } catch {
    return ANON;
  }
});

const clients: Partial<Record<DataAccess, D1DataClient>> = {};

/** The D1 client for one kind of caller; the service client is the shared one. */
export function d1For(access: DataAccess): D1DataClient {
  if (access === "service") return getD1Data();
  clients[access] ??= createD1DataClient(d1Binding, { caller: access === "anon" ? async () => ANON : resolveSessionCaller });
  return clients[access] as D1DataClient;
}

/**
 * The client the callers use. With the default provider this returns what
 * `build()` returns, untouched. With "d1" it returns a lazy proxy: from/rpc to
 * D1, everything else to the Supabase client, which is built only when a
 * caller first touches it (so D1 mode needs no Supabase key to query).
 */
export function withDataProvider<T extends SupabaseClient>(build: () => T, access: DataAccess = "service"): T {
  if (dataProvider() !== "d1") return build();
  let supabase: T | null = null;
  return new Proxy({} as T, {
    get(_target, prop: string | symbol) {
      if (prop === "from" || prop === "rpc") {
        const d1 = d1For(access);
        return prop === "from" ? d1.from.bind(d1) : d1.rpc.bind(d1);
      }
      // Not a promise. `await getServerSupabase()` (an async function returning
      // this proxy) reads "then" to check; answering it from the Supabase client
      // built that client, which throws where there is no Supabase key (staging,
      // MMG-17), so every admin page that awaited the client failed (OPS-495).
      if (prop === "then") return undefined;
      supabase ??= build();
      const value = (supabase as unknown as Record<string | symbol, unknown>)[prop];
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(supabase) : value;
    },
  });
}
