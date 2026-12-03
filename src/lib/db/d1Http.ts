import type { D1Like, D1Statement } from "./d1Client";

// A read-only D1 client over Cloudflare's D1 HTTP API (OPS-467, step 1).
//
// Ported from JetNine (AlwayzLegit/JetNine-Website, src/db/d1-http.ts, OPS-533) to
// this site's D1Like shape (./d1Client.ts: prepare, bind, all, run, batch).
//
// Used only while `next build` runs in CI: there is no Cloudflare request context at
// build time, so the DB binding does not exist, and the prerendered pages (locations,
// practice areas, blog) must still read the staging database. The deploy job already
// holds the Cloudflare token and account id (it deploys the Worker with them), so this
// adds no new key.
//
// Read only: a statement that does not start with select or with is refused before
// any request, and so is a "with" statement that names a write keyword. Errors carry
// the HTTP status and Cloudflare's error code only, never the SQL text, the
// parameters or the token.

export type HttpD1Options = {
  accountId: string;
  apiToken: string;
  databaseId: string;
  databaseName: string;
  /** For tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** For tests. Defaults to console.log. */
  log?: (line: string) => void;
};

type QueryResult = { results?: unknown; success?: boolean; meta?: unknown };
type ApiBody = {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: QueryResult[];
};

export const READ_ONLY_ERROR = "build-time D1 is read only";

/** The first keyword of a statement, after spaces and SQL comments, lower-cased. */
function firstKeyword(sql: string): string {
  let rest = sql;
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (rest.startsWith("--")) {
      const end = rest.indexOf("\n");
      rest = end === -1 ? "" : rest.slice(end + 1);
    } else if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      rest = end === -1 ? "" : rest.slice(end + 2);
    } else break;
  }
  return (rest.match(/^[a-zA-Z]+/)?.[0] ?? "").toLowerCase();
}

/**
 * A "with" statement may end in a write (with ... delete). D1's own parser is the
 * authority, but this client refuses anything that names a write keyword as a word
 * outside a quoted string, so a read-only token is not the only guard.
 */
function mentionsWrite(sql: string): boolean {
  const withoutStrings = sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`/g,
    "''",
  );
  return /\b(insert|update|delete|replace|drop|alter|create|attach|detach|pragma|vacuum|reindex)\b/i.test(
    withoutStrings,
  );
}

function assertReadOnly(sql: string): void {
  const word = firstKeyword(sql);
  if (word !== "select" && word !== "with") throw new Error(READ_ONLY_ERROR);
  if (word === "with" && mentionsWrite(sql)) throw new Error(READ_ONLY_ERROR);
}

function toParam(value: unknown): unknown {
  if (value instanceof Uint8Array) return Array.from(value);
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (value === undefined) return null;
  return value;
}

/** The statement this client hands out: it remembers its SQL and parameters for batch(). */
type HttpStatement = D1Statement & {
  readonly sql: string;
  readonly params: unknown[];
};

export function makeHttpD1(options: HttpD1Options): D1Like {
  const doFetch = options.fetch ?? fetch;
  const log = options.log ?? ((line: string) => console.log(line));
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/d1/database/${encodeURIComponent(options.databaseId)}`;
  let announced = false;

  async function send(sql: string, params: unknown[]): Promise<QueryResult> {
    assertReadOnly(sql);
    if (!announced) {
      announced = true;
      log(`build d1: ${options.databaseName}, read only`);
    }
    const response = await doFetch(`${base}/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sql, params: params.map(toParam) }),
    });
    let body: ApiBody | null = null;
    try {
      body = (await response.json()) as ApiBody;
    } catch {
      body = null;
    }
    if (
      !response.ok ||
      !body ||
      body.success === false ||
      !body.result?.[0] ||
      body.result[0].success === false
    ) {
      const code = body?.errors?.[0]?.code;
      throw new Error(
        `build-time D1 read failed: HTTP ${response.status}${code ? `, Cloudflare error ${code}` : ""}`,
      );
    }
    return body.result[0];
  }

  function statement(sql: string, params: unknown[] = []): HttpStatement {
    return {
      sql,
      params,
      bind(...next: unknown[]) {
        return statement(sql, next);
      },
      async all<T = Record<string, unknown>>() {
        const result = await send(sql, params);
        return { results: ((result.results as T[] | undefined) ?? []) as T[] };
      },
      async run() {
        // D1Like.run() is for writes; at build time it is refused by send() for
        // anything that is not a read, and a read has no changes to report.
        await send(sql, params);
        return { meta: { changes: 0 } };
      },
    };
  }

  return {
    prepare(sql: string) {
      return statement(sql);
    },
    // Reads only, one request each, in order. A batch is a transaction on a real
    // binding; for reads there is nothing to roll back.
    async batch<T = unknown>(statements: D1Statement[]) {
      const out: { results: T[] }[] = [];
      for (const s of statements) out.push(await s.all<T>());
      return out;
    },
  };
}

export type HttpD1 = ReturnType<typeof makeHttpD1>;

/**
 * The client for a build, from the four BUILD_D1_* variables the deploy job sets, or
 * null when any of them is missing (then the caller uses the Worker binding).
 */
export function httpD1FromEnv(
  env: Record<string, string | undefined>,
): D1Like | null {
  const accountId = env.BUILD_D1_ACCOUNT_ID;
  const apiToken = env.BUILD_D1_API_TOKEN;
  const databaseId = env.BUILD_D1_DATABASE_ID;
  const databaseName = env.BUILD_D1_DATABASE_NAME;
  if (!accountId || !apiToken || !databaseId || !databaseName) return null;
  return makeHttpD1({ accountId, apiToken, databaseId, databaseName });
}
