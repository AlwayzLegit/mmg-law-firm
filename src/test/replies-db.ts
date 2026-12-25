import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { D1Like } from "@/lib/db/d1Client";
import { nodeD1 } from "@/test/node-d1";

const ROOT = join(__dirname, "../..");

/** An in-memory database with the real D1 schema, the lead reply tables included. */
export function repliesTestDb(): { sqlite: DatabaseSync; db: D1Like } {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0001_schema.sql", "0002_auth.sql", "0003_lead_replies.sql"]) {
    sqlite.exec(readFileSync(join(ROOT, "migrations/d1", file), "utf8"));
  }
  return { sqlite, db: nodeD1(sqlite) };
}

let n = 0;

/** One made-up enquiry. Returns its id. */
export function addLead(
  sqlite: DatabaseSync,
  a: { email?: string | null; status?: string; createdAt?: Date; description?: string; mergedInto?: string } = {},
): string {
  n += 1;
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  sqlite
    .prepare(
      "INSERT INTO leads (id, full_name, email, phone, description, status, created_at, merged_into) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      id,
      "Pat Example",
      a.email === undefined ? "delivered@resend.dev" : a.email,
      "+12025550123",
      a.description ?? "I was in a car accident last week.",
      a.status ?? "new",
      (a.createdAt ?? new Date("2026-12-27T10:00:00Z")).toISOString(),
      a.mergedInto ?? null,
    );
  return id;
}

export function count(sqlite: DatabaseSync, sql: string, ...params: (string | number | null)[]): number {
  return Number((sqlite.prepare(sql).get(...params) as { n: number }).n);
}
