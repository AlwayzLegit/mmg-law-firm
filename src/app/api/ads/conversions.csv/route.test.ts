import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { nodeD1 } from "@/test/node-d1";

// The real route, the real service client and the real D1 query client over
// Node's SQLite, like src/app/api/leads/route.d1.test.ts. Only the rate limit
// is mocked.

let binding: unknown;
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({ env: binding ? { DB: binding } : {} }),
}));

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  env: {} as Record<string, string>,
}));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/supabase/server", () => ({ isSupabaseConfigured: () => false }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.limit }));

import { ADS_CONVERSION_NAME } from "@/lib/ads/conversion-feed";
import { GET } from "./route";

const SCHEMA_SQL = readFileSync(
  join(process.cwd(), "migrations/d1/0001_schema.sql"),
  "utf8",
);
const PASSWORD = "unit-test-feed-password-0123456789";
const AUTH = `Basic ${Buffer.from(`google-ads:${PASSWORD}`).toString("base64")}`;
const HEADER = "Google Click ID,Conversion Name,Conversion Time";
const DAY_MS = 24 * 60 * 60 * 1000;

function req(authorization: string | null = AUTH) {
  return new NextRequest("https://example.test/api/ads/conversions.csv", {
    headers: {
      "cf-connecting-ip": "203.0.113.7",
      ...(authorization ? { authorization } : {}),
    },
  });
}

type Seed = {
  id: string;
  gclid?: string | null;
  status?: string;
  merged_into?: string | null;
  created_at: string;
};

function database(leads: Seed[]): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  raw.exec(SCHEMA_SQL);
  const insert = raw.prepare(
    "INSERT INTO leads (id, full_name, phone, gclid, status, merged_into, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const l of leads) {
    insert.run(
      l.id,
      "Private Name",
      "+12025550123",
      l.gclid ?? null,
      l.status ?? "new",
      l.merged_into ?? null,
      l.created_at,
    );
  }
  binding = nodeD1(raw);
  return raw;
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("GET /api/ads/conversions.csv", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DATA_PROVIDER", "d1");
    mocks.limit.mockResolvedValue({ allowed: true });
    for (const k of Object.keys(mocks.env)) delete mocks.env[k];
    mocks.env.ADS_FEED_PASSWORD = PASSWORD;
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    binding = undefined;
  });

  it("is off (503) and reads nothing until the password is set", async () => {
    delete mocks.env.ADS_FEED_PASSWORD;
    // No database binding at all: a read would fail the request with 502.
    const res = await GET(req());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error: "ads-feed-not-configured",
    });
  });

  it("answers 401 with a Basic challenge for a missing or wrong password, and reads nothing", async () => {
    for (const header of [
      null,
      "Basic Z29vZ2xlLWFkczp3cm9uZw==",
      `Bearer ${PASSWORD}`,
    ]) {
      const res = await GET(req(header));
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Basic /);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("answers 429 before the password is even looked at", async () => {
    mocks.limit.mockResolvedValue({ allowed: false, retryAfterSeconds: 120 });
    const res = await GET(req());
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("120");
    expect(String(mocks.limit.mock.calls[0][0])).toBe("ads-feed:203.0.113.7");
  });

  it("lists stored enquiries that came from a Google ad, oldest first, and nothing else", async () => {
    const t1 = ago(3 * DAY_MS);
    const t2 = ago(1 * DAY_MS);
    database([
      { id: "a-newer", gclid: "Cj0KCQiA_newer-click", created_at: t2 },
      { id: "b-older", gclid: "EAIaIQobChMI_older", created_at: t1 },
      { id: "c-no-click", gclid: null, created_at: t2 },
      {
        id: "d-spam",
        gclid: "Cj0KCQiA_spam-click",
        status: "spam",
        created_at: t2,
      },
      {
        id: "e-merged",
        gclid: "Cj0KCQiA_merged-click",
        merged_into: "a-newer",
        created_at: t2,
      },
      {
        id: "f-too-old",
        gclid: "Cj0KCQiA_old-click",
        created_at: ago(91 * DAY_MS),
      },
      {
        id: "g-rejected",
        gclid: "Cj0KCQiA_rejected",
        status: "rejected",
        created_at: t2,
      },
    ]);

    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");

    const lines = (await res.text()).trimEnd().split("\r\n");
    expect(lines[0]).toBe(HEADER);
    expect(lines.slice(1).map((l) => l.split(",")[0])).toEqual([
      "EAIaIQobChMI_older",
      "Cj0KCQiA_newer-click",
      "Cj0KCQiA_rejected",
    ]);
    for (const line of lines.slice(1)) {
      const [, name, time] = line.split(",");
      expect(name).toBe(ADS_CONVERSION_NAME);
      expect(time).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+0000$/);
    }
    expect(lines[1].split(",")[2]).toBe(
      `${t1.slice(0, 10)} ${t1.slice(11, 19)}+0000`,
    );
  });

  it("never lets a made-up click id shape the file, and sends nothing of the visitor", async () => {
    const now = ago(60_000);
    database([
      {
        id: "h-comma",
        gclid: "abc,Injected Name,2020-01-01 00:00:00+0000",
        created_at: now,
      },
      { id: "i-formula", gclid: "=HYPERLINK(1)", created_at: now },
      {
        id: "j-newline",
        gclid: "Cj0KCQiA_line\r\nextra,row,here",
        created_at: now,
      },
      { id: "k-short", gclid: "abc", created_at: now },
      { id: "l-empty", gclid: "", created_at: now },
      { id: "m-real", gclid: "Cj0KCQiA_real-click-id", created_at: now },
    ]);

    const body = await (await GET(req())).text();
    expect(body.trimEnd().split("\r\n")).toHaveLength(2);
    expect(body).toContain("Cj0KCQiA_real-click-id");
    expect(body).not.toContain("Private Name");
    expect(body).not.toContain("2025550123");
    expect(body).not.toContain("m-real");
  });

  it("is a header line alone when no enquiry came from an ad", async () => {
    database([{ id: "n-organic", gclid: null, created_at: ago(60_000) }]);
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`${HEADER}\r\n`);
  });

  it("answers 502 with no detail when the database fails, and logs no row", async () => {
    binding = undefined; // D1 mode with no binding: every query fails loudly.
    const res = await GET(req());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: "query-failed" });
  });
});
