import { describe, expect, it, vi } from "vitest";

import {
  PATH_TEST_FIRST_KEY,
  PATH_TEST_LAST_KEY,
  readPathTestWith,
  runLeadPathTestWith,
  type PathTestBucket,
  type PathTestDeps,
  type PathTestPush,
} from "./path-test";

const NOW = new Date("2026-12-21T16:41:00.000Z");
const OK_PUSH: PathTestPush = {
  keys: true,
  switchOn: true,
  status: "ok",
  signed: true,
  decrypted: true,
  audit: 1,
};

function makeBucket() {
  const store = new Map<string, string>();
  const bucket: PathTestBucket = {
    put: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    get: vi.fn(async (k: string) =>
      store.has(k) ? { text: async () => store.get(k)! } : null,
    ),
    list: vi.fn(async () => ({ objects: [], truncated: false })),
    delete: vi.fn(async (k: string) => {
      store.delete(k);
    }),
  };
  return { store, bucket };
}

function stream(lines: object[]): ReadableStream<Uint8Array> {
  const text = lines.map((l) => JSON.stringify(l)).join("\n");
  return new Response(text).body!;
}

function setup(over: Partial<PathTestDeps> = {}) {
  const { store, bucket } = makeBucket();
  const createLead = vi.fn<
    (i: unknown) => Promise<{ ok: true; pageId: string }>
  >(async () => ({ ok: true, pageId: "p1" }));
  const updateLead = vi.fn<
    (i: unknown) => Promise<{ ok: true; pageId: string }>
  >(async () => ({ ok: true, pageId: "p1" }));
  const binding = { createLead, updateLead };
  const chat = vi.fn(async () => ({
    ok: true as const,
    stream: stream([
      {
        t: "text",
        v: "Hello Test, we received your enquiry about a car accident in Glendale.",
      },
      { t: "end" },
    ]),
  }));
  const sendEmail = vi.fn<PathTestDeps["sendEmail"]>(async () => ({
    ok: true,
    id: "em_1",
  }));
  const deps: PathTestDeps = {
    binding,
    siteBase: "https://www.mmg-lawfirm.com",
    draft: { binding: { chat }, bucket, leads: { binding } },
    sendEmail,
    retry: { delays: [] },
    pushSelftest: async () => OK_PUSH,
    devices: async () => 2,
    bucket,
    rehearsalSwitch: false,
    now: () => NOW,
    hex: () => "1a2b3c4d",
    ...over,
  };
  return { deps, store, bucket, createLead, updateLead, chat, sendEmail };
}

describe("runLeadPathTestWith", () => {
  it("runs every stage with a made-up enquiry and writes the marker", async () => {
    const t = setup();
    const r = await runLeadPathTestWith(t.deps);
    expect(r.ok).toBe(true);
    expect(r.stages).toEqual({
      pointer: "ok",
      draft: "ok",
      email: "ok",
      alert: "ok",
    });
    expect(r.devices).toBe(2);
    // the pointer: rehearsal true, a made-up id, the daily kind, no person's data
    const input = t.createLead.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.rehearsal).toBe(true);
    expect(input.siteRef).toBe("selftest-daily-1a2b3c4d");
    expect(input.kind).toBe("daily test");
    expect(input.adminUrl).toBe("https://www.mmg-lawfirm.com/admin/leads");
    // the board row moves to Draft ready
    expect(t.updateLead).toHaveBeenCalledWith({
      siteRef: "selftest-daily-1a2b3c4d",
      status: "Draft ready",
    });
    // the email goes to Resend's test inbox only
    expect(t.sendEmail.mock.calls[0]![0].to).toBe("delivered@resend.dev");
    // the draft object is deleted again
    expect(t.bucket.delete).toHaveBeenCalledWith(
      "lead-drafts/selftest-daily-1a2b3c4d.json",
    );
    // the marker holds words, a count and times only
    const marker = JSON.parse(t.store.get(PATH_TEST_LAST_KEY)!);
    expect(marker.at).toBe(NOW.toISOString());
    expect(JSON.stringify(marker)).not.toContain("p1");
    expect(JSON.stringify(marker)).not.toContain("selftest");
    // the draft marker the real route records
    expect(
      [...t.store.keys()].some((k) =>
        k.startsWith("lead-events/draft-ok/2026-12-21/selftest-daily-"),
      ),
    ).toBe(true);
  });

  it("does not run the draft when the pointer is refused", async () => {
    const t = setup();
    t.createLead.mockResolvedValue({
      ok: false as never,
      reason: "refused",
    } as never);
    const r = await runLeadPathTestWith(t.deps);
    expect(r.stages.pointer).toBe("failed");
    expect(r.stages.draft).toBe("failed");
    expect(r.reasons.draft).toBe("not run");
    expect(t.chat).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
  });

  it("counts a draft refused for budget as skipped, and still ok", async () => {
    const t = setup();
    t.chat.mockResolvedValue({ ok: false as never, reason: "budget" } as never);
    const r = await runLeadPathTestWith(t.deps);
    expect(r.stages.draft).toBe("skipped");
    expect(r.reasons.draft).toBe("budget");
    expect(r.ok).toBe(true);
  });

  it("fails a draft for any other reason, with the reason word", async () => {
    const t = setup();
    t.chat.mockResolvedValue({
      ok: false as never,
      reason: "upstream",
    } as never);
    const r = await runLeadPathTestWith(t.deps);
    expect(r.stages.draft).toBe("failed");
    expect(r.reasons.draft).toBe("upstream");
    expect(r.ok).toBe(false);
  });

  it("fails the email stage when the answer has no message id", async () => {
    const t = setup();
    t.sendEmail.mockResolvedValue({ ok: true } as never);
    const r = await runLeadPathTestWith(t.deps);
    expect(r.stages.email).toBe("failed");
    expect(r.reasons.email).toBe("no message id");
    expect(r.ok).toBe(false);
  });

  it("is not ok with no desk device, though every stage is ok", async () => {
    const t = setup({ devices: async () => 0 });
    const r = await runLeadPathTestWith(t.deps);
    expect(r.stages).toEqual({
      pointer: "ok",
      draft: "ok",
      email: "ok",
      alert: "ok",
    });
    expect(r.devices).toBe(0);
    expect(r.ok).toBe(false);
  });

  it("fails the alert stage with the first thing missing", async () => {
    const t = setup({
      pushSelftest: async () => ({
        ...OK_PUSH,
        switchOn: false,
        status: "off",
      }),
    });
    const r = await runLeadPathTestWith(t.deps);
    expect(r.stages.alert).toBe("failed");
    expect(r.reasons.alert).toBe("alerts off");
  });

  it("never throws when a dependency throws", async () => {
    const t = setup({
      pushSelftest: async () => {
        throw new Error("boom");
      },
      devices: async () => {
        throw new Error("boom");
      },
    });
    const r = await runLeadPathTestWith(t.deps);
    expect(r.stages.alert).toBe("failed");
    expect(r.devices).toBeNull();
    expect(r.ok).toBe(false);
  });

  it("honours off only where the rehearsal switch is on", async () => {
    const prod = setup({ rehearsalSwitch: false });
    const a = await runLeadPathTestWith(prod.deps, { off: "draft" });
    expect(a.stages.draft).toBe("ok");
    expect(prod.chat).toHaveBeenCalled();

    const staging = setup({ rehearsalSwitch: true });
    const b = await runLeadPathTestWith(staging.deps, { off: "draft" });
    expect(b.stages.draft).toBe("failed");
    expect(b.reasons.draft).toBe("switched off");
    expect(staging.chat).not.toHaveBeenCalled();
    expect(b.ok).toBe(false);

    // an unknown stage name switches nothing off
    const c = await runLeadPathTestWith(setup({ rehearsalSwitch: true }).deps, {
      off: "nothing",
    });
    expect(c.ok).toBe(true);
  });

  it("writes first.json once, and last.json every time", async () => {
    const t = setup();
    await runLeadPathTestWith(t.deps);
    const firstWrites = () =>
      (t.bucket.put as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c) => c[0] === PATH_TEST_FIRST_KEY,
      ).length;
    expect(firstWrites()).toBe(1);
    await runLeadPathTestWith({
      ...t.deps,
      now: () => new Date(NOW.getTime() + 86_400_000),
    });
    expect(firstWrites()).toBe(1);
    expect(JSON.parse(t.store.get(PATH_TEST_FIRST_KEY)!).at).toBe(
      NOW.toISOString(),
    );
    expect(JSON.parse(t.store.get(PATH_TEST_LAST_KEY)!).at).toBe(
      new Date(NOW.getTime() + 86_400_000).toISOString(),
    );
  });
});

describe("readPathTestWith", () => {
  it("reads both markers", async () => {
    const t = setup();
    await runLeadPathTestWith(t.deps);
    expect(await readPathTestWith(t.bucket)).toEqual({
      at: NOW.toISOString(),
      firstAt: NOW.toISOString(),
      ok: true,
      stages: { pointer: "ok", draft: "ok", email: "ok", alert: "ok" },
      devices: 2,
    });
  });

  it("is null with no bucket, no marker, or a bad marker", async () => {
    expect(await readPathTestWith(null)).toBeNull();
    const { bucket, store } = makeBucket();
    expect(await readPathTestWith(bucket)).toBeNull();
    store.set(PATH_TEST_LAST_KEY, "not json");
    expect(await readPathTestWith(bucket)).toBeNull();
  });

  it("rejects a marker with a stage word that is not on the list", async () => {
    const { bucket, store } = makeBucket();
    store.set(
      PATH_TEST_LAST_KEY,
      JSON.stringify({
        at: NOW.toISOString(),
        ok: true,
        stages: { pointer: "ok", draft: "<script>", email: "ok", alert: "ok" },
        devices: 1,
      }),
    );
    expect(await readPathTestWith(bucket)).toBeNull();
  });

  it("gives firstAt null when first.json is missing, and devices null when not a count", async () => {
    const { bucket, store } = makeBucket();
    store.set(
      PATH_TEST_LAST_KEY,
      JSON.stringify({
        at: NOW.toISOString(),
        ok: false,
        stages: { pointer: "ok", draft: "ok", email: "ok", alert: "ok" },
        devices: -3,
      }),
    );
    const r = await readPathTestWith(bucket);
    expect(r?.firstAt).toBeNull();
    expect(r?.devices).toBeNull();
  });
});
