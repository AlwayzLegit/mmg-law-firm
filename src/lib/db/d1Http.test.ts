import { describe, expect, it } from "vitest";

import { httpD1FromEnv, makeHttpD1, READ_ONLY_ERROR } from "./d1Http";

// OPS-467: the build-time, read-only D1 client over Cloudflare's HTTP API.

type Call = { url: string; init: RequestInit };

function fakeFetch(body: unknown, status = 200) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

function client(fetchImpl: typeof fetch, lines: string[] = []) {
  return makeHttpD1({
    accountId: "acct1",
    apiToken: "SECRET-TOKEN-VALUE",
    databaseId: "db1",
    databaseName: "mmg-test",
    fetch: fetchImpl,
    log: (line) => lines.push(line),
  });
}

const ok = (results: unknown[]) => ({
  success: true,
  result: [{ success: true, results, meta: {} }],
});

describe("build-time D1 over HTTP", () => {
  it("sends a select with its params and all() returns the rows", async () => {
    const { impl, calls } = fakeFetch(ok([{ slug: "a" }, { slug: "b" }]));
    const out = await client(impl)
      .prepare("select slug from counties where is_published = ?")
      .bind(1)
      .all();
    expect(out.results).toEqual([{ slug: "a" }, { slug: "b" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct1/d1/database/db1/query",
    );
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      sql: "select slug from counties where is_published = ?",
      params: [1],
    });
    expect(
      (calls[0].init.headers as Record<string, string>).authorization,
    ).toBe("Bearer SECRET-TOKEN-VALUE");
  });

  it("logs one line per build, the database name and the word read only, never a key", async () => {
    const { impl } = fakeFetch(ok([]));
    const lines: string[] = [];
    const db = client(impl, lines);
    await db.prepare("select 1").all();
    await db.prepare("select 2").all();
    expect(lines).toEqual(["build d1: mmg-test, read only"]);
  });

  it("allows comments and spaces before select or with", async () => {
    const { impl } = fakeFetch(ok([]));
    const db = client(impl);
    await db.prepare("  -- note\n /* x */ SELECT 1").all();
    await db.prepare("with t as (select 1 as n) select n from t").all();
  });

  it("refuses every write before any request is made", async () => {
    const { impl, calls } = fakeFetch(ok([]));
    const db = client(impl);
    for (const sql of [
      "insert into leads (id) values (1)",
      "update leads set status = 'x'",
      "delete from leads",
      "drop table leads",
      "create table t (a)",
      "pragma writable_schema = 1",
      "replace into leads (id) values (1)",
      "with t as (select 1) delete from leads",
      "with t as (select 1) insert into leads select * from t",
      "",
    ]) {
      await expect(db.prepare(sql).all()).rejects.toThrow(READ_ONLY_ERROR);
      await expect(db.prepare(sql).run()).rejects.toThrow(READ_ONLY_ERROR);
    }
    expect(calls).toHaveLength(0);
  });

  it("does not mistake a write word inside a quoted string for a write", async () => {
    const { impl } = fakeFetch(ok([]));
    await client(impl)
      .prepare("with t as (select 'delete me' as w) select w from t")
      .all();
  });

  it("batch() runs reads one after the other and returns one result set each", async () => {
    const { impl, calls } = fakeFetch(ok([{ n: 1 }]));
    const db = client(impl);
    const out = await db.batch([
      db.prepare("select 1 as n"),
      db.prepare("select ? as n").bind(1),
    ]);
    expect(out).toEqual([{ results: [{ n: 1 }] }, { results: [{ n: 1 }] }]);
    expect(calls).toHaveLength(2);
    await expect(db.batch([db.prepare("delete from leads")])).rejects.toThrow(
      READ_ONLY_ERROR,
    );
  });

  it("errors carry the status and Cloudflare's code, never the SQL, params or token", async () => {
    const { impl } = fakeFetch(
      {
        success: false,
        errors: [{ code: 7003, message: "no such table: secret_table" }],
      },
      400,
    );
    const db = client(impl);
    let message = "";
    try {
      await db
        .prepare("select * from secret_table where email = ?")
        .bind("jane@example.com")
        .all();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(
      "build-time D1 read failed: HTTP 400, Cloudflare error 7003",
    );
    expect(message).not.toMatch(
      /secret_table|jane@example\.com|SECRET-TOKEN-VALUE/,
    );
  });

  it("an answer that is not JSON is an error with the status only", async () => {
    const impl = (async () =>
      new Response("<html>bad gateway</html>", {
        status: 502,
      })) as typeof fetch;
    await expect(client(impl).prepare("select 1").all()).rejects.toThrow(
      "build-time D1 read failed: HTTP 502",
    );
  });
});

describe("httpD1FromEnv", () => {
  const all = {
    BUILD_D1_ACCOUNT_ID: "a",
    BUILD_D1_API_TOKEN: "t",
    BUILD_D1_DATABASE_ID: "d",
    BUILD_D1_DATABASE_NAME: "n",
  };

  it("is null unless all four variables hold a value", () => {
    expect(httpD1FromEnv({})).toBeNull();
    for (const key of Object.keys(all)) {
      expect(httpD1FromEnv({ ...all, [key]: "" })).toBeNull();
      expect(httpD1FromEnv({ ...all, [key]: undefined })).toBeNull();
    }
  });

  it("gives a client when all four are set", () => {
    expect(httpD1FromEnv(all)).not.toBeNull();
  });
});
