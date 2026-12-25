import { beforeEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createD1DataClient } from "@/lib/db/d1Client";
import { D1_SCHEMA } from "@/lib/db/d1Schema.generated";
import { LEAD_REPLY_TABLES } from "@/lib/leads/replies/tables";
import {
  checkWrite,
  EDITOR_TABLES,
  hasPolicies,
  PolicyViolation,
  POLICIES,
  readFilter,
  roleAllows,
  type Caller,
  type PolicyOp,
  type Predicate,
} from "@/lib/db/policies";
import { nodeD1 } from "@/test/node-d1";

// OPS-404: the policy map of the D1 client against the Postgres policies it
// ports. (a) replays supabase/migrations and fails when POLICIES and the
// policies in force differ; (b) one case per policy, generated from POLICIES;
// (c) the client applies the map to reads, embeds and writes; (d) a table with
// no policy is closed.

const ROOT = join(__dirname, "../../..");
const MIGRATIONS = join(ROOT, "supabase/migrations");

// ---- (a) replay the migrations ------------------------------------------------

/** table/name/op of every policy in force after replaying the migrations in order, storage.objects left out. */
function replayPolicies(): Set<string> {
  const inForce = new Map<string, string>(); // "table|name" -> op
  const files = readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const f of files) {
    const raw = readFileSync(join(MIGRATIONS, f), "utf8");
    const sql = raw.replace(/--[^\n]*/g, "");
    // 0039's do-block: the table list is read from the file, the names follow its format() calls.
    const block =
      /foreach t in array array\[([\s\S]*?)\]\s*loop([\s\S]*?)end loop/i.exec(
        sql,
      );
    // Statements outside the do-block, in order.
    const outside = block ? sql.replace(block[0], "") : sql;
    const stmts: { pos: number; run: () => void }[] = [];
    const quoted = String.raw`(?:"([^"]+)"|([a-z_][a-z0-9_]*))`;
    const tbl = String.raw`(?:public\.)?([a-z_][a-z0-9_]*|storage\.objects)`;
    for (const m of outside.matchAll(
      new RegExp(String.raw`drop policy if exists ${quoted} on ${tbl}`, "gi"),
    )) {
      stmts.push({
        pos: m.index ?? 0,
        run: () => inForce.delete(`${m[3]}|${m[1] ?? m[2]}`),
      });
    }
    for (const m of outside.matchAll(
      new RegExp(
        String.raw`create policy ${quoted}\s+on\s+${tbl}\s+for\s+(select|insert|update|delete|all)`,
        "gi",
      ),
    )) {
      stmts.push({
        pos: m.index ?? 0,
        run: () => inForce.set(`${m[3]}|${m[1] ?? m[2]}`, m[4].toLowerCase()),
      });
    }
    if (block) {
      const tables = [...block[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
      const pos = sql.indexOf(block[0]);
      stmts.push({
        pos,
        run: () => {
          for (const t of tables) {
            inForce.delete(`${t}|${t}_admin_all`);
            inForce.set(`${t}|${t}_admin_read`, "select");
            inForce.set(`${t}|${t}_editor_write`, "all");
          }
        },
      });
    }
    stmts.sort((a, b) => a.pos - b.pos).forEach((s) => s.run());
  }
  return new Set(
    [...inForce]
      .filter(([k]) => !k.startsWith("storage.objects|"))
      .map(([k, op]) => `${k.split("|")[0]}/${k.split("|")[1]}/${op}`),
  );
}

describe("policy map covers the policies in force", () => {
  const replayed = replayPolicies();
  const mapped = new Set(POLICIES.map((p) => `${p.table}/${p.name}/${p.op}`));

  it("has one entry for each policy the migrations leave in force, and no other", () => {
    expect([...replayed].filter((x) => !mapped.has(x)).sort()).toEqual([]);
    expect([...mapped].filter((x) => !replayed.has(x)).sort()).toEqual([]);
    const tables = new Set(POLICIES.map((p) => p.table));
    // Printed for the CI log (the proof line of OPS-404).
    process.stdout.write(
      `policy map: ${mapped.size} of ${replayed.size} policies in force, ${tables.size} tables\n`,
    );
    expect(mapped.size).toBe(POLICIES.length); // no duplicate entry
    expect(mapped.size).toBe(replayed.size);
  });

  it("names a migration file that exists for every entry", () => {
    const files = new Set(readdirSync(MIGRATIONS));
    for (const p of POLICIES)
      expect(files.has(p.src), `${p.name} src ${p.src}`).toBe(true);
  });

  it("covers the 14 tables of 0039 with an admin read and an editor write", () => {
    for (const t of EDITOR_TABLES) {
      expect(
        POLICIES.some(
          (p) =>
            p.table === t && p.name === `${t}_admin_read` && p.op === "select",
        ),
      ).toBe(true);
      expect(
        POLICIES.some(
          (p) =>
            p.table === t && p.name === `${t}_editor_write` && p.op === "all",
        ),
      ).toBe(true);
    }
  });

  it("every table of the Postgres twin schema has a policy; the auth_* and lead reply tables do not", () => {
    // No policy means closed to every caller but the service role, which is what the lead reply
    // tables want (src/lib/leads/replies/tables.ts).
    const closed = (t: string) => t.startsWith("auth_") || (LEAD_REPLY_TABLES as readonly string[]).includes(t);
    for (const table of Object.keys(D1_SCHEMA)) {
      expect(hasPolicies(table), table).toBe(!closed(table));
    }
  });
});

// ---- (b) one case per policy ----------------------------------------------------

const CALLERS = {
  service: { kind: "service" } as Caller,
  anon: { kind: "anon" } as Caller,
  none: { kind: "user", userId: "u-none", role: null } as Caller,
  intake: { kind: "user", userId: "u-intake", role: "intake" } as Caller,
  staff: { kind: "user", userId: "u-staff", role: "staff" } as Caller,
  owner: { kind: "user", userId: "u-owner", role: "owner" } as Caller,
};
type CallerName = keyof typeof CALLERS;
const NON_SERVICE = (Object.keys(CALLERS) as CallerName[]).filter(
  (c) => c !== "service",
);

/** Which of the non-service callers pass a predicate on a row that meets its row and self conditions. */
function expectedPass(pred: Predicate, selfRow: boolean): CallerName[] {
  if (pred.always === false) return [];
  return NON_SERVICE.filter((n) => {
    const c = CALLERS[n];
    if (!roleAllows(pred.role, c)) return false;
    if (pred.self) return c.kind === "user" && selfRow;
    return true;
  });
}

// A throwaway table named like the real one with just the columns the row
// conditions read: the SQL of readFilter runs unchanged.
function scratch(table: string) {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE "${table}" (id INTEGER PRIMARY KEY, is_published INTEGER, is_approved INTEGER, local_angle_md TEXT, published_at TEXT, user_id TEXT, owner_id TEXT)`,
  );
  return db;
}

const NOW = "2026-11-29T12:00:00.000Z";
function visibleIds(
  db: DatabaseSync,
  table: string,
  op: "select" | "update" | "delete",
  caller: Caller,
): number[] {
  const params: unknown[] = [];
  const f = readFilter(table, op, caller, params, NOW);
  const sql = `SELECT id FROM "${table}"${f === null ? "" : ` WHERE ${f}`} ORDER BY id`;
  return (db.prepare(sql).all(...(params as never[])) as { id: number }[]).map(
    (r) => r.id,
  );
}

describe("each policy, by caller", () => {
  const usingOps: Record<PolicyOp, ("select" | "update" | "delete")[]> = {
    select: ["select"],
    insert: [],
    update: ["update"],
    delete: ["delete"],
    all: ["select", "update", "delete"],
  };

  for (const p of POLICIES) {
    it(`${p.table}: ${p.name} (${p.op})`, () => {
      // 1) the role and self part of USING, for every kind of caller, on rows built to pass the row condition
      const db = scratch(p.table);
      const rows = [
        {
          id: 1,
          is_published: 1,
          is_approved: 1,
          local_angle_md: "x",
          published_at: null,
          user_id: "u-owner",
          owner_id: "u-owner",
        },
      ];
      for (const r of rows) {
        db.prepare(`INSERT INTO "${p.table}" VALUES (?,?,?,?,?,?,?)`).run(
          ...(Object.values(r) as never[]),
        );
      }
      for (const op of usingOps[p.op]) {
        // Only this policy's table is read, and other policies of the table may let more callers in:
        // a caller this policy lets in must see the row.
        for (const name of expectedPass(p.using, true)) {
          // a self policy shows the row of user_id/owner_id u-owner to that user only
          if (p.using.self && name !== "owner") continue;
          expect(
            visibleIds(db, p.table, op, CALLERS[name]),
            `${name} ${op}`,
          ).toContain(1);
        }
        // A caller no policy of the table lets in sees nothing.
        const others = POLICIES.filter(
          (q) => q.table === p.table && usingOps[q.op].includes(op),
        );
        for (const name of NON_SERVICE) {
          if (
            others.some((q) =>
              expectedPass(q.using, name === "owner").includes(name),
            )
          )
            continue;
          expect(
            visibleIds(db, p.table, op, CALLERS[name]),
            `${name} ${op}`,
          ).toEqual([]);
        }
        // The service role is not filtered.
        expect(readFilter(p.table, op, CALLERS.service, [])).toBeNull();
      }

      // 2) row conditions
      if (p.using.row) {
        const db2 = scratch(p.table);
        const ins = db2.prepare(
          `INSERT INTO "${p.table}" VALUES (?,?,?,?,?,?,?)`,
        );
        const live = {
          is_published: 1,
          is_approved: 1,
          local_angle_md: "Glendale angle",
          published_at: "2026-11-01T00:00:00.000Z",
        };
        ins.run(
          1,
          live.is_published,
          live.is_approved,
          live.local_angle_md,
          live.published_at,
          null,
          null,
        ); // passes
        ins.run(2, 0, 0, live.local_angle_md, live.published_at, null, null); // not published / not approved
        if (p.using.row === "location_page_live") {
          ins.run(3, 1, 1, null, null, null, null); // published, no angle
          ins.run(4, 1, 1, "   ", null, null, null); // published, blank angle
        }
        if (p.using.row === "blog_post_live") {
          ins.run(3, 1, 1, null, null, null, null); // published, no date: live
          ins.run(4, 1, 1, null, "2026-12-25T00:00:00.000Z", null, null); // scheduled in the future
        }
        const want = p.using.row === "blog_post_live" ? [1, 3] : [1];
        expect(visibleIds(db2, p.table, "select", CALLERS.anon)).toEqual(want);
      }

      // 3) self condition: only the caller's own rows
      if (p.using.self) {
        const db3 = scratch(p.table);
        const ins = db3.prepare(
          `INSERT INTO "${p.table}" VALUES (?,?,?,?,?,?,?)`,
        );
        ins.run(1, 0, 0, null, null, "u-owner", "u-owner");
        ins.run(2, 0, 0, null, null, "u-staff", "u-staff");
        // A caller no other policy of the table lets in: an admin of the table's own kind
        // (role "admin") or a signed-in user with no role (a self policy open to anyone).
        const probe: Caller =
          p.using.role === "anyone"
            ? { kind: "user", userId: "u-owner", role: null }
            : { kind: "user", userId: "u-owner", role: "intake" };
        const op = p.op === "all" ? "update" : "select";
        const others = POLICIES.filter(
          (q) =>
            q.table === p.table &&
            q !== p &&
            usingOps[q.op].includes(op) &&
            expectedPass(q.using, true).includes(
              p.using.role === "anyone" ? "none" : "intake",
            ),
        );
        // Only own rows, unless another policy of the table shows more to this caller.
        if (!others.length)
          expect(visibleIds(db3, p.table, op, probe)).toEqual([1]);
        expect(visibleIds(db3, p.table, op, CALLERS.anon)).toEqual([]);
      }

      // 4) WITH CHECK: a row the caller may write passes, one it may not raises 42501
      const writeOps =
        p.op === "all"
          ? (["insert", "update"] as const)
          : p.op === "insert" || p.op === "update"
            ? ([p.op] as const)
            : ([] as const);
      for (const op of writeOps) {
        const pred: Predicate = p.check ?? p.using;
        const mine = p.using.self ? { [p.using.self]: "u-owner" } : {};
        for (const name of expectedPass(pred, true)) {
          // `self` policies pass only for the matching row; others for any row
          if (pred.self && name !== "owner") continue;
          expect(
            () => checkWrite(p.table, op, [mine], CALLERS[name]),
            `${name} ${op}`,
          ).not.toThrow();
        }
        for (const name of NON_SERVICE) {
          const others = POLICIES.filter(
            (q) => q.table === p.table && (q.op === op || q.op === "all"),
          );
          const anyPass = others.some((q) => {
            const c = q.check ?? q.using;
            return expectedPass(c, name === "owner").includes(name);
          });
          if (anyPass) continue;
          expect(
            () => checkWrite(p.table, op, [mine], CALLERS[name]),
            `${name} ${op}`,
          ).toThrow(PolicyViolation);
        }
        expect(() =>
          checkWrite(p.table, op, [mine], CALLERS.service),
        ).not.toThrow();
      }
      // Select and delete policies have no WITH CHECK: nothing but the insert and update policies lets a write in.
      if (p.op === "select") expect(p.check).toBeUndefined();
    });
  }
});

// ---- (c) and (d): the client -------------------------------------------------------

const SCHEMA_SQL = readFileSync(
  join(ROOT, "migrations/d1/0001_schema.sql"),
  "utf8",
);
const AUTH_SQL = readFileSync(
  join(ROOT, "migrations/d1/0002_auth.sql"),
  "utf8",
);

type Row = Record<string, unknown>;
let raw: DatabaseSync;
const as = (caller: Caller) =>
  createD1DataClient(async () => nodeD1(raw), { caller: async () => caller });
const service = () => createD1DataClient(async () => nodeD1(raw));

const pa = (slug: string, name: string) => ({
  slug,
  name,
  short_name: name,
  noun_singular: name,
  noun_plural: name,
  lawyer_phrase: `${name} lawyer`,
});

describe("the client applies the policy map", () => {
  beforeEach(async () => {
    raw = new DatabaseSync(":memory:");
    raw.exec(SCHEMA_SQL);
    raw.exec(AUTH_SQL);
    const s = service();
    const ok = async (r: PromiseLike<{ error: unknown; data: unknown }>) => {
      const res = await r;
      expect(res.error).toBeNull();
      return res.data as Row[];
    };
    const [la] = await ok(
      s
        .from("counties")
        .insert([
          {
            slug: "los-angeles",
            name: "Los Angeles County",
            short_name: "Los Angeles",
            is_published: true,
          },
        ])
        .select(),
    );
    const [glendale] = await ok(
      s
        .from("cities")
        .insert([
          {
            county_id: la.id,
            slug: "glendale",
            name: "Glendale",
            is_published: true,
          },
          {
            county_id: la.id,
            slug: "burbank",
            name: "Burbank",
            is_published: false,
          },
        ])
        .select(),
    );
    const [car, truck, moto] = await ok(
      s
        .from("practice_areas")
        .insert([
          pa("car-accident", "Car Accident"),
          pa("truck-accident", "Truck Accident"),
          pa("motorcycle-accident", "Motorcycle Accident"),
        ])
        .select(),
    );
    await ok(
      s
        .from("location_pages")
        .insert([
          {
            city_id: glendale.id,
            practice_area_id: car.id,
            intro_md: "live",
            is_published: true,
            local_angle_md: "Angle",
          },
          {
            city_id: glendale.id,
            practice_area_id: truck.id,
            intro_md: "draft",
            is_published: false,
            local_angle_md: "Angle",
          },
          {
            city_id: glendale.id,
            practice_area_id: moto.id,
            intro_md: "noangle",
            is_published: true,
            local_angle_md: null,
          },
        ])
        .select(),
    );
    await ok(
      s
        .from("leads")
        .insert([{ full_name: "Test", phone: "+18185550100" }])
        .select(),
    );
  });

  it("an anon read of location_pages sees only the live row", async () => {
    const res = await as(CALLERS.anon)
      .from<Row[]>("location_pages")
      .select("intro_md")
      .order("intro_md");
    expect(res.error).toBeNull();
    expect((res.data ?? []).map((r) => r.intro_md)).toEqual(["live"]);
  });

  it("an anon read sees published cities only, and counts them the same way", async () => {
    const res = await as(CALLERS.anon)
      .from<Row[]>("cities")
      .select("slug", { count: "exact" });
    expect((res.data ?? []).map((r) => r.slug)).toEqual(["glendale"]);
    expect(res.count).toBe(1);
  });

  it("an admin (intake) reads every row of a table with an admin read policy", async () => {
    const res = await as(CALLERS.intake)
      .from<Row[]>("location_pages")
      .select("intro_md");
    expect(res.data).toHaveLength(3);
  });

  it("an embed hides the rows of the embedded table the caller may not read", async () => {
    const anon = await as(CALLERS.anon)
      .from<Row[]>("cities")
      .select("slug, location_pages(intro_md)")
      .eq("slug", "glendale");
    expect(anon.error).toBeNull();
    const pages = ((anon.data ?? [])[0]?.location_pages ?? []) as Row[];
    expect(pages.map((p) => p.intro_md)).toEqual(["live"]);
    const staff = await as(CALLERS.staff)
      .from<Row[]>("cities")
      .select("slug, location_pages(intro_md)")
      .eq("slug", "glendale");
    expect(
      (((staff.data ?? [])[0]?.location_pages ?? []) as Row[]).length,
    ).toBe(3);
  });

  it("an !inner embed and a filter on it only match rows the caller may see", async () => {
    // Burbank is unpublished: an anon join through cities finds no page of it, and the join row of a
    // hidden city does not leak through.
    const sv = service();
    const [burbank] = ((
      await sv.from<Row[]>("cities").select("id").eq("slug", "burbank")
    ).data ?? []) as Row[];
    const [car] = ((await sv.from<Row[]>("practice_areas").select("id")).data ??
      []) as Row[];
    await sv
      .from("location_pages")
      .insert({
        city_id: burbank.id,
        practice_area_id: car.id,
        intro_md: "burbank-car",
        is_published: true,
        local_angle_md: "x",
      });
    const anon = await as(CALLERS.anon)
      .from<Row[]>("location_pages")
      .select("intro_md, cities!inner(slug)")
      .eq("cities.slug", "burbank");
    expect(anon.error).toBeNull();
    expect(anon.data).toEqual([]);
    const staff = await as(CALLERS.staff)
      .from<Row[]>("location_pages")
      .select("intro_md, cities!inner(slug)")
      .eq("cities.slug", "burbank");
    expect((staff.data ?? []).map((r) => r.intro_md)).toEqual(["burbank-car"]);
  });

  it("anon cannot read leads; an admin can; the service role can", async () => {
    expect(
      (await as(CALLERS.anon).from<Row[]>("leads").select("id")).data,
    ).toEqual([]);
    expect(
      (await as(CALLERS.none).from<Row[]>("leads").select("id")).data,
    ).toEqual([]);
    expect(
      ((await as(CALLERS.intake).from<Row[]>("leads").select("id")).data ?? [])
        .length,
    ).toBe(1);
    expect(
      ((await service().from<Row[]>("leads").select("id")).data ?? []).length,
    ).toBe(1);
  });

  it("an intake user cannot write content; a staff user can; an anon caller cannot", async () => {
    const post = { slug: "p1", title: "T", body_md: "b" };
    const refused = await as(CALLERS.intake).from("blog_posts").insert(post);
    expect(refused.error?.code).toBe("42501");
    expect(refused.error?.message).toContain(
      'row-level security policy for table "blog_posts"',
    );
    expect(
      (await as(CALLERS.anon).from("blog_posts").insert(post)).error?.code,
    ).toBe("42501");
    expect(
      (await as(CALLERS.staff).from("blog_posts").insert(post)).error,
    ).toBeNull();
    expect(
      (
        (await service().from<Row[]>("blog_posts").select("slug")).data ?? []
      ).map((r) => r.slug),
    ).toEqual(["p1"]);
  });

  it("an update or delete of rows the caller cannot see touches nothing and raises no error", async () => {
    const upd = await as(CALLERS.intake)
      .from("cities")
      .update({ name: "Hacked" })
      .eq("slug", "glendale")
      .select("slug");
    expect(upd.error).toBeNull();
    expect(upd.data).toEqual([]);
    const del = await as(CALLERS.anon)
      .from("cities")
      .delete()
      .eq("slug", "glendale")
      .select("slug");
    expect(del.error).toBeNull();
    expect(del.data).toEqual([]);
    expect(
      ((
        await service()
          .from<Row[]>("cities")
          .select("name")
          .eq("slug", "glendale")
      ).data ?? [])[0]?.name,
    ).toBe("Glendale");
    const ok = await as(CALLERS.staff)
      .from("cities")
      .update({ name: "Glendale CA" })
      .eq("slug", "glendale")
      .select("name");
    expect(ok.data).toEqual([{ name: "Glendale CA" }]);
  });

  it("only the owner reads api_keys; every caller is refused rate_limits", async () => {
    await service()
      .from("api_keys")
      .insert({ name: "k", prefix: "abcd1234", key_hash: "h", scopes: [] });
    expect(
      (
        (await as(CALLERS.owner).from<Row[]>("api_keys").select("name")).data ??
        []
      ).length,
    ).toBe(1);
    expect(
      (await as(CALLERS.staff).from<Row[]>("api_keys").select("name")).data,
    ).toEqual([]);
    await service()
      .from("rate_limits")
      .insert({
        key: "k",
        count: 1,
        window_started_at: "2026-11-29T00:00:00.000Z",
      });
    for (const name of NON_SERVICE)
      expect(
        (await as(CALLERS[name]).from<Row[]>("rate_limits").select("key")).data,
        name,
      ).toEqual([]);
    expect(
      ((await service().from<Row[]>("rate_limits").select("key")).data ?? [])
        .length,
    ).toBe(1);
  });

  it("a user reads their own admin_profiles row and an admin manages saved views of their own only", async () => {
    const sv = service();
    await sv.from("admin_profiles").insert([
      { user_id: "u-owner", role: "owner", full_name: "Owner" },
      { user_id: "u-staff", role: "staff", full_name: "Staff" },
    ]);
    const mine = await as(CALLERS.none)
      .from<Row[]>("admin_profiles")
      .select("user_id");
    expect(mine.data).toEqual([]);
    const self = await as({ kind: "user", userId: "u-staff", role: null })
      .from<Row[]>("admin_profiles")
      .select("user_id");
    expect(self.data).toEqual([{ user_id: "u-staff" }]);
    expect(
      (
        (
          await as(CALLERS.owner)
            .from<Row[]>("admin_profiles")
            .select("user_id")
        ).data ?? []
      ).length,
    ).toBe(2);

    const mk = (owner: string) => ({
      owner_id: owner,
      name: `view ${owner}`,
      query: "",
    });
    expect(
      (await as(CALLERS.owner).from("lead_saved_views").insert(mk("u-owner")))
        .error,
    ).toBeNull();
    expect(
      (await as(CALLERS.owner).from("lead_saved_views").insert(mk("u-staff")))
        .error?.code,
    ).toBe("42501");
    await sv.from("lead_saved_views").insert(mk("u-staff"));
    expect(
      (
        (await as(CALLERS.owner).from<Row[]>("lead_saved_views").select("name"))
          .data ?? []
      ).map((r) => r.name),
    ).toEqual(["view u-owner"]);
  });

  it("an upsert needs the insert and the update policies", async () => {
    const row = { id: 1, founded_year: 2020 };
    const dup = await as(CALLERS.intake)
      .from("firm_settings")
      .upsert(row, { onConflict: "id" });
    expect(dup.error?.code).toBe("42501");
    expect(
      (
        await as(CALLERS.staff)
          .from("firm_settings")
          .upsert(row, { onConflict: "id" })
      ).error,
    ).toBeNull();
  });

  it("a table with no policy is closed to every caller but the service role (the auth_* tables)", async () => {
    raw
      .prepare(
        "INSERT INTO auth_users (id, email, name, email_verified, created_at, updated_at) VALUES ('u1', 'a@b.c', 'A', 1, 'now', 'now')",
      )
      .run();
    for (const name of NON_SERVICE)
      expect(
        (await as(CALLERS[name]).from<Row[]>("auth_users").select("id")).data,
        name,
      ).toEqual([]);
    expect(
      ((await service().from<Row[]>("auth_users").select("id")).data ?? [])
        .length,
    ).toBe(1);
    expect(
      (
        await as(CALLERS.owner)
          .from("auth_users")
          .insert({ id: "u2", email: "x@y.z", name: "X" })
      ).error?.code,
    ).toBe("42501");
  });

  it("without a caller the client is the service role, as before", async () => {
    expect(
      (
        (await service().from<Row[]>("location_pages").select("intro_md"))
          .data ?? []
      ).length,
    ).toBe(3);
  });
});
