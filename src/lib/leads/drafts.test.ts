import { describe, expect, it, vi } from "vitest";

import { FIRM } from "@/lib/constants";

import {
  DRAFT_PREFIX,
  deleteDraftWith,
  draftKey,
  draftWith,
  retireDraftWith,
  openDraftWith,
  readDraftStream,
  readStoredDraftWith,
  type DraftBucket,
  type DraftDeps,
} from "./drafts";

const GOOD = `Hello Ana, thank you for writing to us. We received your enquiry about your car accident in Glendale. When is a good time to talk? You can reach us at ${FIRM.phone}.`;
const LEAD = "11111111-1111-4111-8111-111111111111";

function stream(lines: unknown[]): ReadableStream<Uint8Array> {
  const text = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  return new Response(text).body as ReadableStream<Uint8Array>;
}
const good = () => [
  { t: "meta", v: { knowledge: "none no page" } },
  { t: "text", v: GOOD.slice(0, 40) },
  { t: "text", v: GOOD.slice(40) },
  { t: "end" },
];

function memoryBucket() {
  const store = new Map<string, string>();
  const bucket: DraftBucket & { store: Map<string, string> } = {
    store,
    put: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    get: vi.fn(async (k: string) =>
      store.has(k) ? { text: async () => store.get(k) as string } : null,
    ),
  };
  return bucket;
}

function deps(over: Partial<DraftDeps> = {}) {
  const updateLead = vi.fn(async () => ({ ok: true as const, pageId: "p" }));
  const chat = vi.fn(async () => ({
    ok: true as const,
    stream: stream(good()),
  }));
  const bucket = memoryBucket();
  const d: DraftDeps = {
    binding: { chat },
    bucket,
    leads: { binding: { createLead: vi.fn(), updateLead } },
    ...over,
  };
  return { d, updateLead, chat, bucket };
}

describe("readDraftStream", () => {
  it("skips the meta line (OPS-490) and joins the text lines", async () => {
    expect(await readDraftStream(stream(good()))).toBe(GOOD);
  });
  it("is null for an error line, a stream with no end, or no text", async () => {
    expect(
      await readDraftStream(stream([{ t: "text", v: "x" }, { t: "error" }])),
    ).toBeNull();
    expect(await readDraftStream(stream([{ t: "text", v: "x" }]))).toBeNull();
    expect(await readDraftStream(stream([{ t: "end" }]))).toBeNull();
  });
});

describe("draftWith", () => {
  it("writes the draft object and moves the board row to Draft ready", async () => {
    const { d, updateLead, chat, bucket } = deps();
    const r = await draftWith(d, { leadId: LEAD, facts: "First name: Ana" });
    expect(r).toEqual({ ok: true, chars: GOOD.length });
    const input = (chat.mock.calls[0] as unknown[])[0] as {
      system: string;
      messages: { role: string; content: string }[];
    };
    expect(input.messages).toEqual([
      { role: "user", content: "First name: Ana" },
    ]);
    expect(input.system).toContain("Never give legal advice");
    const saved = JSON.parse(bucket.store.get(draftKey(LEAD)) as string);
    expect(saved).toMatchObject({ body: GOOD, usedAt: null });
    expect(typeof saved.createdAt).toBe("string");
    expect(updateLead).toHaveBeenCalledWith({
      siteRef: LEAD,
      status: "Draft ready",
    });
    expect(draftKey(LEAD)).toBe(`${DRAFT_PREFIX}${LEAD}.json`);
  });

  it("writes nothing and calls no updateLead when the day's budget is used up", async () => {
    const { d, updateLead, bucket } = deps({
      binding: { chat: async () => ({ ok: false as const, reason: "budget" }) },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await draftWith(d, { leadId: LEAD, facts: "f" })).toEqual({
      ok: false,
      reason: "budget",
    });
    expect(bucket.put).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each(["invalid", "upstream", "timeout"])(
    "writes nothing on a %s refusal",
    async (reason) => {
      const { d, updateLead, bucket } = deps({
        binding: { chat: async () => ({ ok: false as const, reason }) },
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect((await draftWith(d, { leadId: LEAD, facts: "f" })).ok).toBe(false);
      expect(bucket.put).not.toHaveBeenCalled();
      expect(updateLead).not.toHaveBeenCalled();
      warn.mockRestore();
    },
  );

  it("writes nothing when the stream ends in an error line", async () => {
    const { d, updateLead, bucket } = deps({
      binding: {
        chat: async () => ({
          ok: true as const,
          stream: stream([
            { t: "meta", v: {} },
            { t: "error", v: "x" },
          ]),
        }),
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await draftWith(d, { leadId: LEAD, facts: "f" })).toEqual({
      ok: false,
      reason: "no text",
    });
    expect(bucket.put).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("stores no draft that breaks a rule (a dollar figure) and says only the rule word", async () => {
    const { d, updateLead, bucket } = deps({
      binding: {
        chat: async () => ({
          ok: true as const,
          stream: stream([
            { t: "text", v: "Our fee is $500 and we guarantee a win." },
            { t: "end" },
          ]),
        }),
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = await draftWith(d, { leadId: LEAD, facts: "f" });
    expect(r).toEqual({ ok: false, reason: "rule: dollar figure" });
    expect(bucket.put).not.toHaveBeenCalled();
    expect(updateLead).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("$500");
    warn.mockRestore();
  });

  it("fails soft with no binding, no bucket or a bad id, and never throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      await draftWith(deps({ binding: null }).d, { leadId: LEAD, facts: "f" }),
    ).toEqual({ ok: false, reason: "no binding" });
    expect(
      await draftWith(deps({ bucket: null }).d, { leadId: LEAD, facts: "f" }),
    ).toEqual({ ok: false, reason: "no bucket" });
    expect(await draftWith(deps().d, { leadId: "../x", facts: "f" })).toEqual({
      ok: false,
      reason: "bad id",
    });
    const throwing = deps({
      binding: {
        chat: async () => {
          throw new TypeError("boom with a name Ana Lopez");
        },
      },
    });
    const r = await draftWith(throwing.d, { leadId: LEAD, facts: "f" });
    expect(r).toEqual({ ok: false, reason: "TypeError" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Ana");
    warn.mockRestore();
  });

  it("still keeps the draft when the board update fails", async () => {
    const { d, bucket } = deps({
      leads: {
        binding: {
          createLead: vi.fn(),
          updateLead: vi.fn(async () => {
            throw new Error("down");
          }),
        },
      },
    });
    expect((await draftWith(d, { leadId: LEAD, facts: "f" })).ok).toBe(true);
    expect(bucket.store.has(draftKey(LEAD))).toBe(true);
  });
});

describe("reading and retiring a draft", () => {
  it("shows only an unused draft, and retiring one hides it once", async () => {
    const { d, bucket } = deps();
    expect(await openDraftWith(bucket, LEAD)).toBeNull();
    await draftWith(d, { leadId: LEAD, facts: "f" });
    expect((await openDraftWith(bucket, LEAD))?.body).toBe(GOOD);
    expect(
      await retireDraftWith(bucket, LEAD, { by: "admin-1", outcome: "sent" }),
    ).toBe(true);
    expect(await openDraftWith(bucket, LEAD)).toBeNull();
    const kept = await readStoredDraftWith(bucket, LEAD);
    expect(kept?.usedAt).not.toBeNull();
    expect(kept).toMatchObject({ usedBy: "admin-1", outcome: "sent" });
    expect(
      await retireDraftWith(bucket, LEAD, {
        by: "admin-2",
        outcome: "dropped",
      }),
    ).toBe(false);
    expect((await readStoredDraftWith(bucket, LEAD))?.usedBy).toBe("admin-1");
  });
  it("reads a draft stored before OPS-496 (no usedBy, no outcome) as open with null fields", async () => {
    const bucket = memoryBucket();
    bucket.store.set(
      draftKey(LEAD),
      JSON.stringify({ body: GOOD, createdAt: "t", usedAt: null }),
    );
    expect(await openDraftWith(bucket, LEAD)).toMatchObject({
      body: GOOD,
      usedBy: null,
      outcome: null,
    });
    bucket.store.set(
      draftKey(LEAD),
      JSON.stringify({
        body: GOOD,
        createdAt: "t",
        usedAt: "u",
        outcome: "weird",
      }),
    );
    expect((await readStoredDraftWith(bucket, LEAD))?.outcome).toBeNull();
  });
  it("answers null or false, never throws, without a bucket, with a bad id or an unreadable object", async () => {
    expect(await openDraftWith(null, LEAD)).toBeNull();
    expect(
      await retireDraftWith(null, LEAD, { by: "a", outcome: "dropped" }),
    ).toBe(false);
    const bucket = memoryBucket();
    expect(await readStoredDraftWith(bucket, "../x")).toBeNull();
    bucket.store.set(draftKey(LEAD), "not json");
    expect(await readStoredDraftWith(bucket, LEAD)).toBeNull();
  });
});

// Audit MMG-M19: "delete personal data" also removes the stored draft reply.
describe("deleting a draft", () => {
  it("deletes the lead's object, and answers false without a bucket, a delete or a good id", async () => {
    const bucket = memoryBucket();
    bucket.store.set(
      draftKey(LEAD),
      JSON.stringify({ body: GOOD, createdAt: "t", usedAt: null }),
    );
    expect(await deleteDraftWith(bucket, LEAD)).toBe(false); // this fake has no delete
    const withDelete = Object.assign(bucket, {
      delete: vi.fn(async (k: string) => {
        bucket.store.delete(k);
      }),
    });
    expect(await deleteDraftWith(withDelete, "../x")).toBe(false);
    expect(await deleteDraftWith(null, LEAD)).toBe(false);
    expect(await deleteDraftWith(withDelete, LEAD)).toBe(true);
    expect(withDelete.delete).toHaveBeenCalledWith(draftKey(LEAD));
    expect(await readStoredDraftWith(withDelete, LEAD)).toBeNull();
  });
});
