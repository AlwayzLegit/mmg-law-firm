import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  replayHeld,
  replayLogLine,
  type ReplayBucket,
  type ReplayDb,
} from "./replay-held";

// Made-up data only: names like Test Person, phone +15555550123 (a valid US
// shape), address 203.0.113.9 (documentation range).
const RECEIVED = "2026-11-28T10:00:00.000Z";

function held(
  over: Partial<{
    receivedAt: string;
    reason: string;
    lead: Record<string, unknown>;
    consent: Record<string, unknown>;
    v: number;
  }> = {},
) {
  return {
    v: 1,
    receivedAt: RECEIVED,
    reason: "db-insert-failed",
    lead: {
      full_name: "Test Person",
      phone: "(202) 555-0123",
      email: "test.person@example.test",
      description: "Rear-ended on the 134.",
      consent_contact: true,
      practice_area: "car-accidents",
      locale: "hy",
    },
    consent: { ip: "203.0.113.9", userAgent: "vitest-agent" },
    ...over,
  };
}

function fakeBucket(
  initial: Record<string, unknown | string> = {},
  opts: { failDelete?: boolean } = {},
) {
  const objects = new Map<string, string>(
    Object.entries(initial).map(([k, v]) => [
      k,
      typeof v === "string" ? v : JSON.stringify(v),
    ]),
  );
  const bucket: ReplayBucket = {
    list: vi.fn(async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key })),
      truncated: false,
    })),
    get: vi.fn(async (key: string) => {
      const v = objects.get(key);
      return v === undefined ? null : { text: async () => v };
    }),
    delete: vi.fn(async (key: string) => {
      if (opts.failDelete) throw new Error("r2 down");
      objects.delete(key);
    }),
  };
  return { bucket, objects };
}

type Row = Record<string, unknown>;

function fakeDb(
  opts: {
    failInsert?: boolean;
    failDup?: boolean;
    failClaim?: boolean;
    existing?: Row[];
    claims?: Map<string, Row>;
  } = {},
) {
  const leads: Row[] = [...(opts.existing ?? [])];
  const inserts: Row[] = [];
  // api_idempotency: the primary key (principal, idem_key) lets one insert in.
  const claims = opts.claims ?? new Map<string, Row>();
  const db = {
    from(table: string) {
      if (table === "api_idempotency") {
        const filters: Record<string, string> = {};
        let before = "";
        const c: Record<string, unknown> = {};
        c.insert = async (row: Row) => {
          if (opts.failClaim)
            return { error: { code: "XX000", message: "db down" } };
          const k = `${row.principal}/${row.idem_key}`;
          if (claims.has(k))
            return { error: { code: "23505", message: "dup" } };
          claims.set(k, row);
          return { error: null };
        };
        c.delete = () => c;
        c.eq = (col: string, v: string) => ((filters[col] = v), c);
        c.lt = (_col: string, v: string) => ((before = v), c);
        c.select = () => c;
        c.then = (resolve: (v: unknown) => void) => {
          const k = `${filters.principal}/${filters.idem_key}`;
          const row = claims.get(k);
          if (!row || (before && String(row.expires_at) >= before)) {
            return resolve({ data: [], error: null });
          }
          claims.delete(k);
          return resolve({
            data: [{ idem_key: filters.idem_key }],
            error: null,
          });
        };
        return c;
      }
      if (table !== "leads") {
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.maybeSingle = async () => ({
          data: { id: `${table}-id` },
          error: null,
        });
        return chain;
      }
      let phone: unknown;
      let lo = "";
      let hi = "";
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = (_c: string, v: unknown) => ((phone = v), q);
      q.gte = (_c: string, v: string) => ((lo = v), q);
      q.lte = (_c: string, v: string) => ((hi = v), q);
      q.limit = () => q;
      q.then = (resolve: (v: unknown) => void) => {
        if (opts.failDup)
          return resolve({ data: null, error: { message: "db down" } });
        const hit = leads.filter(
          (l) =>
            l.phone === phone &&
            String(l.consent_ts) >= lo &&
            String(l.consent_ts) <= hi,
        );
        return resolve({ data: hit.map((l) => ({ id: l.id })), error: null });
      };
      q.insert = (row: Row) => {
        const ins: Record<string, unknown> = {};
        ins.select = () => ins;
        ins.maybeSingle = async () => {
          if (opts.failInsert)
            return { data: null, error: { message: "db down" } };
          const id = `lead-${leads.length + 1}`;
          leads.push({ ...row, id });
          inserts.push(row);
          return { data: { id }, error: null };
        };
        return ins;
      };
      return q;
    },
  } as unknown as ReplayDb;
  return { db, leads, inserts, claims };
}

const K = (n: string) => `held-leads/2026-11-28/${n}.json`;

describe("replayHeld", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("inserts a valid db-insert-failed record with consent_ts = receivedAt and tag held-replay, then deletes it", async () => {
    const { bucket, objects } = fakeBucket({ [K("a")]: held() });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.ok).toBe(true);
    expect(r.counts).toMatchObject({
      listed: 1,
      valid: 1,
      inserted: 1,
      duplicate: 0,
      invalid: 0,
      kept: 0,
    });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      full_name: "Test Person",
      phone: "+12025550123",
      consent_ts: RECEIVED,
      consent_ip: "203.0.113.9",
      user_agent: "vitest-agent",
      consent_contact: true,
      status: "new",
      practice_area_id: "practice_areas-id",
    });
    expect(inserts[0]!.tags).toEqual(["armenian", "held-replay"]);
    expect(String(inserts[0]!.consent_text).length).toBeGreaterThan(10);
    expect(objects.size).toBe(0);
    expect(r.inserted[0]).toMatchObject({
      id: "lead-1",
      receivedAt: RECEIVED,
      reason: "db-insert-failed",
      isSpam: false,
    });
  });

  it("also tags an app-timeout record captcha-unchecked", async () => {
    const { bucket } = fakeBucket({
      [K("a")]: held({ reason: "app-timeout" }),
    });
    const { db, inserts } = fakeDb();
    await replayHeld({ bucket, db, mode: "live" });
    expect(inserts[0]!.tags).toEqual([
      "armenian",
      "held-replay",
      "captcha-unchecked",
    ]);
  });

  it.each(["app-error", "app-unreachable"] as const)(
    "tags a %s record captcha-unchecked and keeps its reason (MMG-10)",
    async (reason) => {
      const { bucket } = fakeBucket({ [K("a")]: held({ reason }) });
      const { db, inserts } = fakeDb();
      const r = await replayHeld({ bucket, db, mode: "live" });
      expect(inserts[0]!.tags).toEqual([
        "armenian",
        "held-replay",
        "captcha-unchecked",
      ]);
      expect(r.inserted[0]!.reason).toBe(reason);
    },
  );

  it("is idempotent: the object put back after a replay finds the duplicate and inserts nothing", async () => {
    const f = fakeBucket({ [K("a")]: held() });
    const { db, inserts } = fakeDb();
    await replayHeld({ bucket: f.bucket, db, mode: "live" });
    expect(inserts).toHaveLength(1);
    f.objects.set(K("a"), JSON.stringify(held()));
    const second = await replayHeld({ bucket: f.bucket, db, mode: "live" });
    expect(second.counts).toMatchObject({
      listed: 1,
      duplicate: 1,
      inserted: 0,
      kept: 0,
    });
    expect(inserts).toHaveLength(1);
    expect(f.objects.size).toBe(0);
  });

  it("treats a lead the app stored 3 minutes later as a duplicate", async () => {
    const { bucket, objects } = fakeBucket({ [K("a")]: held() });
    const { db, inserts } = fakeDb({
      existing: [
        {
          id: "app-1",
          phone: "+12025550123",
          consent_ts: "2026-11-28T10:03:00.000Z",
        },
      ],
    });
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.counts.duplicate).toBe(1);
    expect(inserts).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it("does not treat the same phone an hour later as a duplicate", async () => {
    const { bucket } = fakeBucket({ [K("a")]: held() });
    const { db, inserts } = fakeDb({
      existing: [
        {
          id: "app-1",
          phone: "+12025550123",
          consent_ts: "2026-11-28T11:00:00.000Z",
        },
      ],
    });
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.counts.inserted).toBe(1);
    expect(inserts).toHaveLength(1);
  });

  it("deletes an invalid record (no phone, broken JSON, wrong version) and inserts nothing", async () => {
    const { bucket, objects } = fakeBucket({
      [K("nophone")]: held({
        lead: { full_name: "Test Person", consent_contact: true },
      }),
      [K("broken")]: "{not json",
      [K("v2")]: held({ v: 2 }),
    });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.counts).toMatchObject({
      listed: 3,
      invalid: 3,
      valid: 0,
      inserted: 0,
      kept: 0,
    });
    expect(inserts).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it("deletes the owner-approved TEST Crew enquiry and never inserts it", async () => {
    const { bucket, objects } = fakeBucket({
      [K("t")]: held({
        lead: {
          full_name: "TEST Crew lead hold check",
          phone: "202-555-0123",
          consent_contact: true,
        },
      }),
    });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.counts).toMatchObject({
      listed: 1,
      test: 1,
      valid: 0,
      inserted: 0,
    });
    expect(inserts).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it("stops the batch on a failing insert, keeps every object and answers db-insert-failed", async () => {
    const { bucket, objects } = fakeBucket({
      [K("a")]: held(),
      [K("b")]: held({
        receivedAt: "2026-11-28T10:05:00.000Z",
        lead: { ...held().lead, phone: "202-555-0124" },
      }),
    });
    const { db } = fakeDb({ failInsert: true });
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r).toMatchObject({ ok: false, error: "db-insert-failed" });
    expect(r.counts).toMatchObject({ listed: 2, inserted: 0, kept: 2 });
    expect(objects.size).toBe(2);
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it("keeps the object and stops when the duplicate check cannot be read", async () => {
    const { bucket, objects } = fakeBucket({ [K("a")]: held() });
    const { db, inserts } = fakeDb({ failDup: true });
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.ok).toBe(false);
    expect(inserts).toHaveLength(0);
    expect(objects.size).toBe(1);
  });

  it("two calls at the same time insert one object once: the loser sees the claim and leaves the object", async () => {
    const f = fakeBucket({ [K("a")]: held() });
    const claims = new Map<string, Row>();
    const a = fakeDb({ claims });
    const b = fakeDb({ claims, existing: a.leads });
    // Run both to the end; whichever gets the claim inserts, the other must not.
    const [ra, rb] = await Promise.all([
      replayHeld({ bucket: f.bucket, db: a.db, mode: "live" }),
      replayHeld({ bucket: f.bucket, db: b.db, mode: "live" }),
    ]);
    expect(ra.counts.inserted + rb.counts.inserted).toBe(1);
    expect(a.inserts.length + b.inserts.length).toBe(1);
    expect(a.leads.filter((l) => l.phone === "+12025550123")).toHaveLength(1);
    // Every claim is let go once the round is over.
    expect(claims.size).toBe(0);
  });

  it("leaves an object alone while another round holds its claim, and takes it over once the lease ran out", async () => {
    const f = fakeBucket({ [K("a")]: held() });
    const claims = new Map<string, Row>();
    const held1 = fakeDb({ claims });
    // Another round holds the claim now.
    await held1.db.from("api_idempotency").insert({
      principal: "replay-held",
      idem_key: createHash("sha256").update(K("a")).digest("hex"),
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    });
    const busy = await replayHeld({
      bucket: f.bucket,
      db: held1.db,
      mode: "live",
    });
    expect(busy).toMatchObject({ ok: true });
    expect(busy.counts).toMatchObject({ listed: 1, inserted: 0, kept: 1 });
    expect(held1.inserts).toHaveLength(0);
    expect(f.objects.size).toBe(1);
    // A claim past its lease belonged to a dead round.
    for (const row of claims.values()) {
      row.expires_at = new Date(Date.now() - 1000).toISOString();
    }
    const after = await replayHeld({
      bucket: f.bucket,
      db: held1.db,
      mode: "live",
    });
    expect(after.counts).toMatchObject({ inserted: 1, kept: 0 });
    expect(claims.size).toBe(0);
  });

  it("releases the claim when the insert fails, so the next round can try again, and stops when the claim itself fails", async () => {
    const f = fakeBucket({ [K("a")]: held() });
    const claims = new Map<string, Row>();
    const failing = fakeDb({ claims, failInsert: true });
    const r = await replayHeld({
      bucket: f.bucket,
      db: failing.db,
      mode: "live",
    });
    expect(r).toMatchObject({ ok: false, error: "db-insert-failed" });
    expect(claims.size).toBe(0);
    expect(f.objects.size).toBe(1);

    const noClaim = fakeDb({ failClaim: true });
    const r2 = await replayHeld({
      bucket: f.bucket,
      db: noClaim.db,
      mode: "live",
    });
    expect(r2).toMatchObject({ ok: false, error: "db-insert-failed" });
    expect(noClaim.inserts).toHaveLength(0);
  });

  it("dry mode takes no claim", async () => {
    const f = fakeBucket({ [K("a")]: held() });
    const claims = new Map<string, Row>();
    const { db } = fakeDb({ claims });
    const spy = vi.spyOn(db, "from");
    await replayHeld({ bucket: f.bucket, db, mode: "dry" });
    expect(spy.mock.calls.map((c) => c[0])).not.toContain("api_idempotency");
    expect(claims.size).toBe(0);
  });

  it("dry mode checks everything and inserts and deletes nothing", async () => {
    const { bucket, objects } = fakeBucket({
      [K("a")]: held(),
      [K("bad")]: held({
        lead: { full_name: "Test Person", consent_contact: true },
      }),
    });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "dry" });
    expect(r.counts).toMatchObject({
      listed: 2,
      valid: 1,
      invalid: 1,
      inserted: 0,
      wouldInsert: 1,
      kept: 2,
    });
    expect(inserts).toHaveLength(0);
    expect(bucket.delete).not.toHaveBeenCalled();
    expect(objects.size).toBe(2);
  });

  it("selftest mode reads only held-leads/selftest/replay/ and never inserts or deletes", async () => {
    const { bucket } = fakeBucket({
      [K("real")]: held(),
      "held-leads/selftest/replay/1.json": held(),
      "held-leads/selftest/replay/2.json": held({
        lead: { full_name: "Crew Replay Selftest" },
      }),
      "held-leads/selftest/other.json": held(),
    });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "selftest" });
    expect(r.counts).toMatchObject({
      listed: 2,
      valid: 1,
      invalid: 1,
      wouldInsert: 1,
    });
    expect(inserts).toHaveLength(0);
    expect(bucket.delete).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(bucket.list)
        .mock.calls.every(([o]) => o.prefix === "held-leads/selftest/replay/"),
    ).toBe(true);
  });

  it("live and dry mode skip held-leads/selftest/", async () => {
    const { bucket, objects } = fakeBucket({
      "held-leads/selftest/replay/1.json": held(),
    });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.counts.listed).toBe(0);
    expect(inserts).toHaveLength(0);
    expect(objects.size).toBe(1);
  });

  it("sets the sixth record from one address inside an hour to spam", async () => {
    const objs: Record<string, unknown> = {};
    for (let i = 0; i < 6; i++) {
      objs[K(`r${i}`)] = held({
        receivedAt: new Date(Date.parse(RECEIVED) + i * 60_000).toISOString(),
        lead: { ...held().lead, phone: `202-555-01${10 + i}` },
      });
    }
    const { bucket } = fakeBucket(objs);
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.counts).toMatchObject({ inserted: 6, spam: 1 });
    expect(inserts.filter((i) => i.status === "spam")).toHaveLength(1);
    expect(r.inserted.filter((l) => l.isSpam)).toHaveLength(1);
  });

  it("sets a honeypot-filled record to spam, like /api/leads", async () => {
    const { bucket } = fakeBucket({
      [K("a")]: held({ lead: { ...held().lead, company: "Bot Inc" } }),
    });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "live" });
    expect(r.counts.spam).toBe(1);
    expect(inserts[0]!.status).toBe("spam");
  });

  it("writes consent_contact from the held body", async () => {
    // The schema on main still requires true; a body that says false is invalid
    // there, so it is deleted and not stored as consenting. OPS-410 relaxes the
    // schema; the column then follows what the person ticked.
    const { bucket } = fakeBucket({
      [K("a")]: held({ lead: { ...held().lead, consent_contact: false } }),
    });
    const { db, inserts } = fakeDb();
    const r = await replayHeld({ bucket, db, mode: "live" });
    for (const row of inserts) expect(row.consent_contact).toBe(false);
    expect(r.counts.inserted + r.counts.invalid).toBe(1);
  });

  it("keeps the object when its delete fails; the next round drops it as a duplicate", async () => {
    const f = fakeBucket({ [K("a")]: held() }, { failDelete: true });
    const { db, inserts } = fakeDb();
    const first = await replayHeld({ bucket: f.bucket, db, mode: "live" });
    expect(first.counts).toMatchObject({ inserted: 1, kept: 1 });
    const second = await replayHeld({ bucket: f.bucket, db, mode: "live" });
    expect(second.counts.duplicate).toBe(1);
    expect(inserts).toHaveLength(1);
  });

  it("reads at most 25 records per call", async () => {
    const objs: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      objs[K(`x${i}`)] = held({
        lead: { ...held().lead, phone: `202-555-02${10 + i}` },
      });
    }
    const { bucket } = fakeBucket(objs);
    const r = await replayHeld({ bucket, db: fakeDb().db, mode: "dry" });
    expect(r.counts.listed).toBe(25);
  });

  it("logs counts only: no lead field, address or object key", async () => {
    const lines: string[] = [];
    for (const m of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, m).mockImplementation(
        (...a: unknown[]) => void lines.push(a.map(String).join(" ")),
      );
    }
    const { bucket } = fakeBucket({ [K("a")]: held(), [K("b")]: "{not json" });
    const r = await replayHeld({ bucket, db: fakeDb().db, mode: "live" });
    lines.push(replayLogLine("live", r.counts));
    const all = lines.join("\n");
    for (const secret of [
      "Test Person",
      "+12025550123",
      "202-555-0123",
      "test.person@example.test",
      "Rear-ended",
      "203.0.113.9",
      "held-leads/",
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(all).toContain("[replay-held] mode=live listed=2 inserted=1");
  });
});
