/**
 * Row-level security of the Postgres database, ported to the D1 client
 * (OPS-404, part 2b of OPS-353).
 *
 * In Postgres every read and write of the anon key and of a signed-in admin is
 * filtered by the 53 policies in supabase/migrations (replayed in order, the
 * do-block of 0039 included). D1 has no row-level security, so in D1 mode the
 * client applies the same rules itself: one POLICIES list, one entry per policy
 * in force, with Postgres' semantics kept:
 *
 *   - policies are permissive: a row passes an operation when ANY policy for
 *     it passes (select + all for reads, insert + all for inserts, ...);
 *   - USING picks the rows a read, update or delete may touch; WITH CHECK tests
 *     the rows an insert or update writes;
 *   - a table with no policy is closed (the service role still gets in);
 *   - the service role bypasses everything.
 *
 * Callers (src/lib/db/provider.ts):
 *   service  getServiceSupabase()  bypasses, as the service-role key does.
 *   user     getServerSupabase()   the signed-in admin; the role is the
 *                                  admin_profiles.role of the session user.
 *   anon     getStaticSupabase()   no session.
 *
 * Source of every entry: the migration named in `src`. The test
 * src/lib/db/policies.test.ts replays the migrations and fails when this list
 * and the database's policies differ in one table, name or operation.
 *
 * The three helpers: is_admin() = the caller has an admin_profiles row (any
 * role); is_editor() = role owner or staff (migration 0039: intake is read
 * only); is_owner() = role owner (migration 0031).
 */

export type Role = "owner" | "staff" | "intake";

export type Caller =
  | { kind: "service" }
  | { kind: "anon" }
  | { kind: "user"; userId: string; role: Role | null };

export type PolicyOp = "select" | "insert" | "update" | "delete" | "all";
export type Op = "select" | "insert" | "update" | "delete";

/** Who may pass: any admin_profiles row, owner or staff, owner only, or anyone. */
export type RoleNeed = "admin" | "editor" | "owner" | "anyone";

/**
 * A predicate of a policy. `role` is checked on the caller; `self` names a
 * column that must equal the caller's user id (auth.uid() = col); `always`
 * false is the deny-all policy; `row` names one of the row conditions below
 * (only on select policies: WITH CHECK never needs one).
 */
export type Predicate = {
  role: RoleNeed;
  self?: string;
  always?: boolean;
  row?: RowCondition;
};

export type RowCondition =
  | "published" // is_published
  | "location_page_live" // is_published and local_angle_md is not null and length(trim(local_angle_md)) > 0
  | "blog_post_live" // is_published and (published_at is null or published_at <= now())
  | "approved"; // is_approved

export interface Policy {
  table: string;
  name: string;
  op: PolicyOp;
  using: Predicate;
  /** WITH CHECK; absent on select and delete policies. */
  check?: Predicate;
  /** The migration the policy comes from. */
  src: string;
}

const PUBLIC_READ = (
  table: string,
  row: RowCondition | undefined,
  src: string,
): Policy => ({
  table,
  name: `${table}_public_read`,
  op: "select",
  using: { role: "anyone", row },
  src,
});

/** The 14 tables of migration 0039's do-block: admin read + editor write. */
export const EDITOR_TABLES = [
  "blog_posts",
  "case_results",
  "cities",
  "counties",
  "legal_pages",
  "location_pages",
  "practice_areas",
  "testimonials",
  "attorney_profiles",
  "firm_settings",
  "message_templates",
  "content_topics",
  "agent_instructions",
  "agent_questions",
] as const;

const adminAll = (table: string, src: string): Policy => ({
  table,
  name: `${table}_admin_all`,
  op: "all",
  using: { role: "admin" },
  check: { role: "admin" },
  src,
});

const denyAll = (table: string, src: string): Policy => ({
  table,
  name: `${table}_deny_all`,
  op: "all",
  using: { role: "anyone", always: false },
  check: { role: "anyone", always: false },
  src,
});

export const POLICIES: readonly Policy[] = [
  // 0002_rls.sql, 0004, 0006, 0007: published rows are public.
  PUBLIC_READ("counties", "published", "0002_rls.sql"),
  PUBLIC_READ("cities", "published", "0002_rls.sql"),
  PUBLIC_READ("practice_areas", "published", "0002_rls.sql"),
  PUBLIC_READ("location_pages", "location_page_live", "0002_rls.sql"),
  PUBLIC_READ("blog_posts", "blog_post_live", "0002_rls.sql"),
  PUBLIC_READ("testimonials", "approved", "0002_rls.sql"),
  PUBLIC_READ("case_results", "published", "0002_rls.sql"),
  PUBLIC_READ("attorney_profiles", "published", "0004_attorney_profiles.sql"),
  PUBLIC_READ("legal_pages", "published", "0006_legal_pages.sql"),
  PUBLIC_READ("firm_settings", undefined, "0007_firm_settings.sql"),

  // 0039_intake_read_only.sql: admin read + editor write on 14 tables
  // (replaced their <table>_admin_all policies).
  ...EDITOR_TABLES.flatMap((table): Policy[] => [
    {
      table,
      name: `${table}_admin_read`,
      op: "select",
      using: { role: "admin" },
      src: "0039_intake_read_only.sql",
    },
    {
      table,
      name: `${table}_editor_write`,
      op: "all",
      using: { role: "editor" },
      check: { role: "editor" },
      src: "0039_intake_read_only.sql",
    },
  ]),

  // 0017_redirects.sql (+ 0039 for the write policy)
  {
    table: "redirects",
    name: "redirects public read",
    op: "select",
    using: { role: "anyone" },
    src: "0017_redirects.sql",
  },
  {
    table: "redirects",
    name: "redirects admin write",
    op: "all",
    using: { role: "editor" },
    check: { role: "editor" },
    src: "0039_intake_read_only.sql",
  },

  // Admin only (any admin_profiles row, intake included).
  adminAll("leads", "0002_rls.sql"),
  adminAll("lead_notes", "0002_rls.sql"),
  adminAll("admin_profiles", "0002_rls.sql"),
  adminAll("lead_messages", "0022_lead_messages.sql"),
  adminAll("tasks", "0023_tasks.sql"),
  adminAll("agent_runs", "0031_content_agent.sql"),
  {
    table: "audit_log",
    name: "audit_admin_read",
    op: "select",
    using: { role: "admin" },
    src: "0002_rls.sql",
  },

  // A signed-in user reads their own admin_profiles row (even with no role).
  {
    table: "admin_profiles",
    name: "admin_profiles_self",
    op: "select",
    using: { role: "anyone", self: "user_id" },
    src: "0002_rls.sql",
  },

  // An admin manages only their own saved views.
  {
    table: "lead_saved_views",
    name: "lead_saved_views_owner",
    op: "all",
    using: { role: "admin", self: "owner_id" },
    check: { role: "admin", self: "owner_id" },
    src: "0020_lead_saved_views.sql",
  },

  // Owner only.
  {
    table: "api_keys",
    name: "api_keys_owner_all",
    op: "all",
    using: { role: "owner" },
    check: { role: "owner" },
    src: "0031_content_agent.sql",
  },

  // Deny all: service role only.
  denyAll("rate_limits", "0013_rate_limits_deny_policy.sql"),
  denyAll("api_idempotency", "0031_content_agent.sql"),
  denyAll("error_counts", "0040_error_counts.sql"),
];

// --- evaluation --------------------------------------------------------------

export function roleAllows(need: RoleNeed, caller: Caller): boolean {
  if (caller.kind === "service") return true;
  if (need === "anyone") return true;
  if (caller.kind !== "user" || !caller.role) return false;
  if (need === "admin") return true;
  if (need === "editor")
    return caller.role === "owner" || caller.role === "staff";
  return caller.role === "owner";
}

const q = (s: string) => `"${s}"`;

/** SQL for a row condition; `now` is the request time as stored (ISO-8601 UTC text). */
function rowSql(
  table: string,
  cond: RowCondition,
  params: unknown[],
  now: string,
): string {
  const col = (c: string) => `${q(table)}.${q(c)}`;
  switch (cond) {
    case "published":
      return `${col("is_published")} = 1`;
    case "approved":
      return `${col("is_approved")} = 1`;
    case "location_page_live":
      return `(${col("is_published")} = 1 AND ${col("local_angle_md")} IS NOT NULL AND length(trim(${col("local_angle_md")})) > 0)`;
    case "blog_post_live":
      params.push(now);
      return `(${col("is_published")} = 1 AND (${col("published_at")} IS NULL OR ${col("published_at")} <= ?))`;
  }
}

/** The USING part of one policy for this caller as SQL, or null when the caller cannot pass it. */
function usingSql(
  p: Policy,
  caller: Caller,
  params: unknown[],
  now: string,
): string | null {
  const u = p.using;
  if (u.always === false) return null;
  if (!roleAllows(u.role, caller)) return null;
  const parts: string[] = [];
  if (u.self) {
    if (caller.kind !== "user") return null;
    params.push(caller.userId);
    parts.push(`${q(p.table)}.${q(u.self)} = ?`);
  }
  if (u.row) parts.push(rowSql(p.table, u.row, params, now));
  return parts.length ? parts.join(" AND ") : "1";
}

const forOp = (op: Op): PolicyOp[] => [op, "all"];

export function policiesFor(table: string, op: Op): Policy[] {
  return POLICIES.filter((p) => p.table === table && forOp(op).includes(p.op));
}

/** True when this table has at least one policy (any operation). */
export function hasPolicies(table: string): boolean {
  return POLICIES.some((p) => p.table === table);
}

/**
 * The WHERE fragment (and its params, pushed in text order) that limits the
 * rows `caller` may see or touch with `op`. Null: no restriction (the service
 * role). "0": nothing. `select` is also ANDed into update and delete by the
 * client, as Postgres does when a statement needs to read the row.
 */
export function readFilter(
  table: string,
  op: Op,
  caller: Caller,
  params: unknown[],
  now = new Date().toISOString(),
): string | null {
  if (caller.kind === "service") return null;
  const ors: string[] = [];
  const local: unknown[] = [];
  for (const p of policiesFor(table, op)) {
    const sql = usingSql(p, caller, local, now);
    if (sql !== null) ors.push(sql);
  }
  if (!ors.length) return "0";
  params.push(...local);
  return `(${ors.map((o) => `(${o})`).join(" OR ")})`;
}

export class PolicyViolation extends Error {
  readonly code = "42501";
  constructor(readonly table: string) {
    super(`new row violates row-level security policy for table "${table}"`);
    this.name = "PolicyViolation";
  }
}

function checkPasses(
  c: Predicate | undefined,
  caller: Caller,
  row: Record<string, unknown>,
  op: "insert" | "update",
): boolean {
  if (!c) return false;
  if (c.always === false) return false;
  if (!roleAllows(c.role, caller)) return false;
  if (c.self) {
    if (caller.kind !== "user") return false;
    // An update that does not write the column keeps the stored value, which the
    // USING filter already limited to the caller's own rows.
    if (op === "update" && row[c.self] === undefined) return true;
    return row[c.self] === caller.userId;
  }
  return true;
}

/**
 * WITH CHECK for rows an insert or update writes. Throws PolicyViolation
 * (Postgres' 42501) when no policy for `op` lets the caller write one of them.
 * Postgres tests a policy's WITH CHECK, or its USING when it has none.
 */
export function checkWrite(
  table: string,
  op: "insert" | "update",
  rows: Record<string, unknown>[],
  caller: Caller,
): void {
  if (caller.kind === "service") return;
  const policies = policiesFor(table, op);
  for (const row of rows) {
    const ok = policies.some((p) =>
      checkPasses(p.check ?? p.using, caller, row, op),
    );
    if (!ok) throw new PolicyViolation(table);
  }
}
