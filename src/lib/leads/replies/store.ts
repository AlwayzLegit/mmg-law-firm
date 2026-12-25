/**
 * Automatic lead replies: two small helpers over the D1 binding. Every statement in this folder
 * is written out with bound parameters; nothing a visitor typed is ever joined into SQL.
 */
import type { D1Like } from "@/lib/db/d1Client";

export type Db = D1Like;

export async function rows<T = Record<string, unknown>>(
  db: Db,
  sql: string,
  ...params: unknown[]
): Promise<T[]> {
  const res = await db.prepare(sql).bind(...params).all<T>();
  return res.results ?? [];
}

export async function first<T = Record<string, unknown>>(
  db: Db,
  sql: string,
  ...params: unknown[]
): Promise<T | null> {
  return (await rows<T>(db, sql, ...params))[0] ?? null;
}

/** Runs one write and answers how many rows it changed. */
export async function run(db: Db, sql: string, ...params: unknown[]): Promise<number> {
  const res = await db.prepare(sql).bind(...params).run();
  return Number(res.meta?.changes ?? 0);
}

export function isoNow(now: Date = new Date()): string {
  return now.toISOString();
}

/** One audit_log row. Never throws: an audit gap must not break the path that made it. */
export async function auditRow(
  db: Db,
  entry: {
    actorId?: string | null;
    entity: string;
    entityId: string | null;
    action: string;
    diff?: Record<string, unknown>;
  },
): Promise<boolean> {
  try {
    await run(
      db,
      "INSERT INTO audit_log (actor_id, entity, entity_id, action, diff) VALUES (?, ?, ?, ?, ?)",
      entry.actorId ?? null,
      entry.entity,
      entry.entityId,
      entry.action,
      entry.diff ? JSON.stringify(entry.diff) : null,
    );
    return true;
  } catch {
    console.warn("[lead-replies] audit row not written");
    return false;
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
