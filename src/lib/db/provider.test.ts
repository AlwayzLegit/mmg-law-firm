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

describe("awaiting the d1 client (OPS-495)", () => {
  it("is not a thenable, so await never builds the Supabase client", async () => {
    vi.stubEnv("DATA_PROVIDER", "d1");
    const build = vi.fn((): SupabaseClient => {
      throw new Error("Your project's URL and Key are required to create a Supabase client!");
    });
    const got = withDataProvider(build, "session");
    // What an async getServerSupabase() does when it returns the proxy.
    const resolved = await (async () => got)();
    expect(resolved).toBe(got);
    expect(build).not.toHaveBeenCalled();
    // A query still goes to D1 with no Supabase key.
    const res = await resolved.from("counties").select("id");
    expect(res.error?.message).toContain("needs the D1 binding DB");
    expect(build).not.toHaveBeenCalled();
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

describe("build-time D1 over HTTP (OPS-467)", () => {
  const BUILD = {
    NEXT_PHASE: "phase-production-build",
    BUILD_D1_ACCOUNT_ID: "acct",
    BUILD_D1_API_TOKEN: "TOKEN-VALUE",
    BUILD_D1_DATABASE_ID: "dbid",
    BUILD_D1_DATABASE_NAME: "mmg-law-staging",
  };

  function stubBuild(env: Record<string, string>) {
    vi.stubEnv("DATA_PROVIDER", "d1");
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  }

  async function freshProvider() {
    vi.resetModules();
    return import("@/lib/db/provider");
  }

  it("during a build with the four variables, reads go over the HTTP client, not the binding", async () => {
    stubBuild(BUILD);
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: [{ success: true, results: [{ slug: "la" }], meta: {} }],
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { withDataProvider: wrap } = await freshProvider();
      // No binding is bound in this test: a read that works came over HTTP.
      const res = await wrap(() => fakeSupabase().client, "service")
        .from("counties")
        .select("slug");
      expect(res.error).toBeNull();
      expect(res.data).toEqual([{ slug: "la" }]);
      expect(fetchMock).toHaveBeenCalled();
      const [url, init] = fetchMock.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe(
        "https://api.cloudflare.com/client/v4/accounts/acct/d1/database/dbid/query",
      );
      expect(JSON.parse(String(init.body)).sql).toMatch(/^select /i);
      expect(log).toHaveBeenCalledWith("build d1: mmg-law-staging, read only");
      expect(JSON.stringify(log.mock.calls)).not.toContain("TOKEN-VALUE");
    } finally {
      vi.unstubAllGlobals();
      log.mockRestore();
    }
  });

  it("a write during a build is refused, as an error in the result", async () => {
    stubBuild(BUILD);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { withDataProvider: wrap } = await freshProvider();
      const res = await wrap(() => fakeSupabase().client, "service")
        .from("counties")
        .insert({ slug: "x", name: "X", short_name: "X" });
      expect(res.error).not.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("outside a build the binding is used even when the variables are set", async () => {
    const { NEXT_PHASE: _skip, ...rest } = BUILD;
    void _skip;
    stubBuild(rest);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { withDataProvider: wrap } = await freshProvider();
      const res = await wrap(() => fakeSupabase().client, "service")
        .from("counties")
        .select("slug");
      expect(res.error?.message).toContain("needs the D1 binding DB");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("during a build with a variable missing, it falls back to the binding", async () => {
    stubBuild({ ...BUILD, BUILD_D1_API_TOKEN: "" });
    const { withDataProvider: wrap } = await freshProvider();
    const res = await wrap(() => fakeSupabase().client, "service")
      .from("counties")
      .select("slug");
    expect(res.error?.message).toContain("needs the D1 binding DB");
  });
});
