import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { createD1DataClient, type D1Like } from "@/lib/db/d1Client";
import type { Caller } from "@/lib/db/policies";
import { buildBetterAuth } from "@/lib/auth/better";
import { authRowsFromSupabase } from "@/lib/auth/import-users";
import { consumeLink, issueLink } from "@/lib/auth/links";

// Smoke test against a REAL D1 database (wrangler's local one, in workerd),
// not the Node SQLite fake: it proves the schema file and the client's SQL
// run on D1's engine. It only runs when D1_SMOKE=1 and the schema has been
// applied to the local D1, which the "D1 data layer" job in .github/workflows/ci.yml does:
//
//   wrangler d1 execute DB --local --persist-to .wrangler/state --config cloudflare/wrangler.d1-ci.jsonc --file migrations/d1/0001_schema.sql
//   D1_SMOKE=1 pnpm exec vitest run src/lib/db/d1Smoke.test.ts
//
// Steps 10 and 11 (OPS-404) run the policy map on the same engine.
// Steps 8 and 9 (OPS-365) run the admin sign-in on the same engine: a user
// imported from Supabase rows signs in through Better Auth and gets a session
// row, and a recovery token works once. They apply migrations/d1/0002_auth.sql
// themselves, statement by statement (it is additive and safe to run twice).
//
// It uses no secret and no Cloudflare account: the database is local.

const RUN = process.env.D1_SMOKE === "1";
type Row = Record<string, unknown>;
// A fresh name per run, so the test can run twice against the same local database.
const RUN_ID = `smoke-${Date.now().toString(36)}`;

describe.skipIf(!RUN)("d1 smoke (local D1)", () => {
  let dispose: () => Promise<void>;
  let db: D1Like;
  const passed: string[] = [];

  beforeAll(async () => {
    const { getPlatformProxy } = await import("wrangler");
    const proxy = await getPlatformProxy<{ DB: D1Like }>({ configPath: "cloudflare/wrangler.d1-ci.jsonc", persist: { path: ".wrangler/state/v3" } });
    dispose = proxy.dispose;
    db = proxy.env.DB;
    // OPS-365: the Better Auth tables. Statements are split on ";" outside comments.
    const sql = readFileSync(join(process.cwd(), "migrations/d1/0002_auth.sql"), "utf8");
    const code = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    for (const st of code.split(";").map((x) => x.trim()).filter(Boolean)) await db.prepare(st).run();
  }, 60_000);

  afterAll(async () => {
    process.stdout.write(`d1 smoke: ${passed.length} of 12\n`);
    await dispose?.();
  });

  const client = () => createD1DataClient(async () => db);

  it("1. reads published practice areas (the health check)", async () => {
    const res = await client().from<Row[]>("practice_areas").select("slug, is_published").eq("is_published", true).limit(1);
    expect(res.error).toBeNull();
    expect(res.data).toEqual([]); // empty schema, no seed rows yet: the query ran
    passed.push("read");
  });

  it("2. inserts and reads a lead, JSON and booleans decoded", async () => {
    const c = client();
    const ins = await c.from<Row>("leads").insert({ full_name: RUN_ID, phone: "+18185550100", intake: { a: 1 }, tags: [RUN_ID] }).select("id, status, tags, intake, updated_at").single();
    expect(ins.error).toBeNull();
    expect(ins.data).toMatchObject({ status: "new", tags: [RUN_ID], intake: { a: 1 } });
    const read = await c.from<Row>("leads").select("full_name").eq("id", ins.data!.id).single();
    expect(read.data).toEqual({ full_name: RUN_ID });
    passed.push("insert");
  });

  it("3. finds rows by tag with .contains()", async () => {
    const res = await client().from<Row[]>("leads").select("full_name").contains("tags", [RUN_ID]);
    expect(res.data).toEqual([{ full_name: RUN_ID }]);
    passed.push("contains");
  });

  it("4. embeds practice_areas(slug) and nested !inner embeds", async () => {
    const c = client();
    const { data: pa } = await c.from<Row>("practice_areas").insert({ slug: RUN_ID, name: "Smoke", short_name: "Smoke", noun_singular: "s", noun_plural: "s", lawyer_phrase: "s" }).select("id").single();
    await c.from("leads").update({ practice_area_id: pa!.id }).eq("full_name", RUN_ID);
    const one = await c.from<Row[]>("leads").select("full_name, practice_areas(slug)").eq("full_name", RUN_ID);
    expect(one.data).toEqual([{ full_name: RUN_ID, practice_areas: { slug: RUN_ID } }]);
    const { data: county } = await c.from<Row>("counties").insert({ slug: `${RUN_ID}-county`, name: "Smoke County", short_name: "Smoke" }).select("id").single();
    const { data: city } = await c.from<Row>("cities").insert({ county_id: county!.id, slug: `${RUN_ID}-city`, name: "Smoke City" }).select("id").single();
    await c.from("location_pages").insert({ city_id: city!.id, practice_area_id: pa!.id });
    const nested = await c
      .from<Row[]>("location_pages")
      .select("id, cities!inner(slug, counties!inner(slug)), practice_areas!inner(slug)")
      .eq("cities.counties.slug", `${RUN_ID}-county`)
      .eq("practice_areas.slug", RUN_ID);
    expect(nested.data).toEqual([{ id: expect.any(String), cities: { slug: `${RUN_ID}-city`, counties: { slug: `${RUN_ID}-county` } }, practice_areas: { slug: RUN_ID } }]);
    passed.push("embed");
  });

  it("5. counts rows and touches updated_at through the trigger", async () => {
    const c = client();
    const head = await c.from("leads").select("id", { count: "exact", head: true }).eq("full_name", RUN_ID);
    expect(head.count).toBe(1);
    const before = await c.from<Row>("counties").select("updated_at").eq("slug", `${RUN_ID}-county`).single();
    await new Promise((r) => setTimeout(r, 15));
    await c.from("counties").update({ region: "x" }).eq("slug", `${RUN_ID}-county`);
    const after = await c.from<Row>("counties").select("updated_at").eq("slug", `${RUN_ID}-county`).single();
    expect(String(after.data!.updated_at) > String(before.data!.updated_at)).toBe(true);
    passed.push("count");
  });

  // OPS-364: the Postgres functions that run in code on D1.
  it("6. bump_rate_limit counts inside a window", async () => {
    const call = () => client().rpc<Row>("bump_rate_limit", { p_key: `smoke:${RUN_ID}`, p_window_seconds: 3600 }).maybeSingle();
    expect((await call()).data?.count).toBe(1);
    const second = await call();
    expect(second.error).toBeNull();
    expect(second.data?.count).toBe(2);
    passed.push("rate-limit");
  });

  it("7. claim_content_topics claims a queued topic once", async () => {
    const c = client();
    const { data: agentRun } = await c.from<Row>("agent_runs").insert({ agent_name: RUN_ID }).select("id").single();
    const { data: topic } = await c.from<Row>("content_topics").insert({ keyword: `${RUN_ID} keyword`, priority: 0 }).select("id").single();
    const first = await c.rpc<Row[]>("claim_content_topics", { p_run_id: agentRun!.id, p_limit: 1, p_topic_ids: [topic!.id] });
    expect(first.error).toBeNull();
    expect(first.data).toHaveLength(1);
    expect(first.data![0]).toMatchObject({ id: topic!.id, status: "claimed", claimed_by_run_id: agentRun!.id });
    const again = await c.rpc<Row[]>("claim_content_topics", { p_run_id: agentRun!.id, p_limit: 1, p_topic_ids: [topic!.id] });
    expect(again.data).toEqual([]);
    passed.push("claim");
  });

  // Steps 8 and 9: the admin sign-in (OPS-365).
  const USER_ID = crypto.randomUUID();
  const EMAIL = `${RUN_ID}@smoke.test`;
  const PASSWORD = "smoke test password";
  const auth = () => buildBetterAuth({ database: db, db, secret: "smoke-secret-smoke-secret-smoke-secret!", secure: false, allow: async () => true });
  const count = async (sql: string, ...binds: unknown[]) => Number(((await db.prepare(sql).bind(...binds).all<{ n: number }>()).results[0] ?? { n: 0 }).n);

  it("8. a user imported from Supabase rows signs in through Better Auth and gets a session row", async () => {
    const { users, accounts } = authRowsFromSupabase([{ id: USER_ID, email: EMAIL, encrypted_password: bcrypt.hashSync(PASSWORD, 4), email_confirmed_at: "2026-01-01T00:00:00Z" }]);
    const u = users[0];
    const a = accounts[0];
    await db.prepare("INSERT INTO auth_users (id, email, name, email_verified, banned_until, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(u.id, u.email, u.name, u.email_verified, u.banned_until, u.created_at, u.updated_at).run();
    await db.prepare("INSERT INTO auth_accounts (id, user_id, account_id, provider_id, password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(a.id, a.user_id, a.account_id, a.provider_id, a.password, a.created_at, a.updated_at).run();
    await db.prepare("INSERT INTO admin_profiles (user_id, role, full_name, password_set) VALUES (?, 'owner', 'Smoke', 1)").bind(USER_ID).run();
    const res = await auth().api.signInEmail({ body: { email: EMAIL, password: PASSWORD }, headers: new Headers() });
    expect(res.user.id).toBe(USER_ID);
    expect(await count("SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?", USER_ID)).toBe(1);
    passed.push("sign-in");
  });

  it("9. a recovery token works once and is refused the second time", async () => {
    const { token } = await issueLink(db, { userId: USER_ID, type: "recovery" });
    expect(await consumeLink(db, { token, type: "recovery" })).toBe(USER_ID);
    expect(await consumeLink(db, { token, type: "recovery" })).toBeNull();
    passed.push("link");
  });

  // Steps 10 and 11: the policy map (OPS-404) on D1's own engine.
  const asCaller = (caller: Caller) => createD1DataClient(async () => db, { caller: async () => caller });

  it("10. an anon caller sees the published location page of two seeded rows", async () => {
    const c = client();
    const { data: county } = await c.from<Row>("counties").insert({ slug: `${RUN_ID}-pcounty`, name: "Policy County", short_name: "Policy", is_published: true }).select("id").single();
    const { data: city } = await c.from<Row>("cities").insert({ county_id: county!.id, slug: `${RUN_ID}-pcity`, name: "Policy City", is_published: true }).select("id").single();
    const pa = (slug: string) => ({ slug: `${RUN_ID}-${slug}`, name: slug, short_name: slug, noun_singular: "s", noun_plural: "s", lawyer_phrase: "s" });
    const { data: areas } = await c.from<Row[]>("practice_areas").insert([pa("p-live"), pa("p-draft")]).select("id, slug");
    const idOf = (slug: string) => areas!.find((a) => a.slug === `${RUN_ID}-${slug}`)!.id;
    await c.from("location_pages").insert([
      { city_id: city!.id, practice_area_id: idOf("p-live"), intro_md: "live", is_published: true, local_angle_md: "A local angle" },
      { city_id: city!.id, practice_area_id: idOf("p-draft"), intro_md: "draft", is_published: false, local_angle_md: "A local angle" },
    ]);
    const anon = await asCaller({ kind: "anon" }).from<Row[]>("location_pages").select("intro_md").eq("city_id", city!.id);
    expect(anon.error).toBeNull();
    expect(anon.data).toEqual([{ intro_md: "live" }]);
    expect(((await c.from<Row[]>("location_pages").select("intro_md").eq("city_id", city!.id)).data ?? []).length).toBe(2);
    passed.push("anon-read");
  });

  it("11. an intake user's insert into blog_posts is refused with 42501, a staff user's passes", async () => {
    const post = (slug: string) => ({ slug: `${RUN_ID}-${slug}`, title: slug, body_md: "body" });
    const intake = await asCaller({ kind: "user", userId: "smoke-intake", role: "intake" }).from("blog_posts").insert(post("intake"));
    expect(intake.error?.code).toBe("42501");
    const staff = await asCaller({ kind: "user", userId: "smoke-staff", role: "staff" }).from("blog_posts").insert(post("staff"));
    expect(staff.error).toBeNull();
    const rows = await client().from<Row[]>("blog_posts").select("slug").like("slug", `${RUN_ID}-%`);
    expect((rows.data ?? []).map((r) => r.slug)).toEqual([`${RUN_ID}-staff`]);
    passed.push("write-refused");
  });

  it("12. a scoped key like the blog job's reads the admin API and can't publish; the old shared key is refused", async () => {
    const { generateToken } = await import("@/lib/api/api-keys");
    const t = generateToken();
    const old = `old-shared-${RUN_ID}`;
    vi.stubEnv("ADMIN_API_KEY", old);
    vi.resetModules();
    vi.doMock("@/lib/supabase/admin", () => ({ getServiceSupabase: () => client() }));
    vi.doMock("@/lib/db/configured", () => ({ isServiceDataConfigured: () => true, isDataConfigured: () => false }));
    try {
      const made = await client().from<Row>("api_keys").insert({
        name: RUN_ID, prefix: t.prefix, key_hash: t.hash, scopes: ["blog:read", "blog:write", "agent:read", "agent:write"],
      });
      expect(made.error).toBeNull();
      const { authenticateApi } = await import("@/lib/api/auth");
      const { GET } = await import("@/app/api/admin/blog/route");
      const ask = (token: string) => new Request("https://x.test/api/admin/blog?status=all&limit=5", { headers: { authorization: `Bearer ${token}` } });
      const status = async (token: string, scopes: Parameters<typeof authenticateApi>[1]) => {
        const r = await authenticateApi(ask(token), scopes);
        return r.ok ? 200 : r.response.status;
      };
      expect((await GET(ask(t.token))).status).toBe(200);
      expect(await status(t.token, ["agent:read", "agent:write", "blog:write"])).toBe(200);
      expect(await status(t.token, ["blog:publish"])).toBe(403);
      expect((await GET(ask(old))).status).toBe(401);
      expect(await status(old, [])).toBe(401);
      passed.push("api-key");
    } finally {
      vi.doUnmock("@/lib/supabase/admin");
      vi.doUnmock("@/lib/db/configured");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
