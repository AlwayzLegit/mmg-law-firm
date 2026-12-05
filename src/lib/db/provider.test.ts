import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  dataProvider,
  resolveSessionCaller,
  withDataProvider,
} from "@/lib/db/provider";
import { nodeD1 } from "@/test/node-d1";

// No Cloudflare context in a unit test unless a test binds one: the D1 path asks
// for it and must fail loudly.
let binding: unknown;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({ env: binding ? { DB: binding } : {} }),
}));

// The session behind getServerSupabase() (OPS-404): a test sets who is signed in.
let sessionUser: { id: string; email: string | null } | null = null;
vi.mock("@/lib/auth/session", () => ({
  getSessionUser: async () => sessionUser,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  binding = undefined;
  sessionUser = null;
});

function fakeSupabase() {
  const from = vi.fn(() => "supabase-from");
  const rpc = vi.fn(() => "supabase-rpc");
  const client = {
    from,
    rpc,
    auth: { getUser: () => "user" },
    storage: "bucket",
  };
  return { client: client as unknown as SupabaseClient, from, rpc };
}

describe("DATA_PROVIDER", () => {
  it("is supabase unless the value is exactly d1", () => {
    expect(dataProvider()).toBe("supabase");
    for (const v of ["", "D1", "d1 ", "true", "1", "supabase"]) {
      vi.stubEnv("DATA_PROVIDER", v);
      expect(dataProvider()).toBe("supabase");
    }
    vi.stubEnv("DATA_PROVIDER", "d1");
    expect(dataProvider()).toBe("d1");
  });

  it("by default hands back the Supabase client itself, untouched", () => {
    const { client, from } = fakeSupabase();
    const got = withDataProvider(() => client);
    expect(got).toBe(client);
    expect(from).not.toHaveBeenCalled();
  });

  it("with d1 sends from() and rpc() to D1 and everything else to Supabase, built lazily", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const { client, from, rpc } = fakeSupabase();
    const build = vi.fn(() => client);
    const got = withDataProvider(build);
    // Querying never builds the Supabase client (so it needs no Supabase key).
    const res = await got.from("counties").select("id");
    expect(build).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
    // No D1 binding in this test: the failure is in the result, never a throw.
    expect(res.data).toBeNull();
    expect(res.error?.message).toContain("needs the D1 binding DB");
    // A function that moved (OPS-364) goes to D1 too, and fails the same way without the binding.
    const moved = await got.rpc("bump_rate_limit", {
      p_key: "k",
      p_window_seconds: 60,
    });
    expect(moved.error?.message).toContain("needs the D1 binding DB");
    // The policy helpers are role checks of the policy map, not rpc() calls: PGRST202, as PostgREST says for an unknown name.
    const fn = await got.rpc("is_admin", {});
    expect(fn.error?.code).toBe("PGRST202");
    expect(rpc).not.toHaveBeenCalled();
    // auth and storage still come from Supabase.
    expect((got.auth as unknown as { getUser(): string }).getUser()).toBe(
      "user",
    );
    expect((got as unknown as { storage: string }).storage).toBe("bucket");
    expect(build).toHaveBeenCalledTimes(1);
  });
});

describe("who is asking (OPS-404)", () => {
  const SCHEMA_SQL = readFileSync(
    join(__dirname, "../../../migrations/d1/0001_schema.sql"),
    "utf8",
  );
  const post = { slug: "p", title: "T", body_md: "b" };

  function bindDatabase() {
    const raw = new DatabaseSync(":memory:");
    raw.exec(SCHEMA_SQL);
    binding = nodeD1(raw);
    return raw;
  }

  it("a getStaticSupabase-style client reads as anon: published rows only", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const raw = bindDatabase();
    raw.exec(
      "INSERT INTO counties (slug, name, short_name, is_published) VALUES ('a', 'A', 'A', 1), ('b', 'B', 'B', 0)",
    );
    const anon = withDataProvider(() => fakeSupabase().client, "anon");
    const res = await anon.from("counties").select("slug");
    expect(res.error).toBeNull();
    expect(res.data).toEqual([{ slug: "a" }]);
    const svc = withDataProvider(() => fakeSupabase().client, "service");
    expect(
      ((await svc.from("counties").select("slug")).data ?? []).length,
    ).toBe(2);
  });

  it("a getServerSupabase-style client takes the role of the session user's admin_profiles row", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const raw = bindDatabase();
    raw.exec(
      "INSERT INTO admin_profiles (user_id, role, full_name, password_set) VALUES ('u-intake', 'intake', 'I', 1), ('u-staff', 'staff', 'S', 1)",
    );
    const session = withDataProvider(() => fakeSupabase().client, "session");

    sessionUser = null; // not signed in: anon, refused
    expect((await session.from("blog_posts").insert(post)).error?.code).toBe(
      "42501",
    );
    sessionUser = { id: "u-intake", email: null }; // intake reads, never writes
    expect((await session.from("blog_posts").insert(post)).error?.code).toBe(
      "42501",
    );
    sessionUser = { id: "u-stranger", email: null }; // signed in, no admin_profiles row
    expect((await session.from("blog_posts").insert(post)).error?.code).toBe(
      "42501",
    );
    sessionUser = { id: "u-staff", email: null };
    expect((await session.from("blog_posts").insert(post)).error).toBeNull();
  });

  it("a session that cannot be read is anon, never admin", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    // No D1 binding: the role lookup fails.
    sessionUser = { id: "u-staff", email: null };
    expect(await resolveSessionCaller()).toEqual({ kind: "anon" });
    sessionUser = null;
    expect(await resolveSessionCaller()).toEqual({ kind: "anon" });
  });
});
