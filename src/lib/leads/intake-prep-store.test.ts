import { describe, expect, it, vi } from "vitest";

import type { DraftBucket, DraftsBinding } from "./drafts";
import {
  PREP_PREFIX,
  deletePrepWith,
  prepKey,
  prepWith,
  readPrepStream,
  readPrepWith,
  type PrepDeps,
} from "./intake-prep-store";

const LEAD = "11111111-1111-4111-8111-111111111111";
const TEXT =
  "Hit on 2026-11-02 and the insurer wrote I must answer by December 20.";

function stream(lines: unknown[]): ReadableStream<Uint8Array> {
  const text = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  return new Response(text).body as ReadableStream<Uint8Array>;
}
const answer = (
  input: unknown = {
    likely_area: "car-accidents",
    dates: [{ quote: "2026-11-02", kind: "incident" }],
  },
) => [
  { t: "meta", v: { knowledge: "none no page" } },
  { t: "tool", name: "intake_prep", input },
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
    delete: vi.fn(async (k: string) => {
      store.delete(k);
    }),
  };
  return bucket;
}

function deps(over: Partial<PrepDeps> = {}, lines: unknown[] = answer()) {
  const chat = vi.fn<DraftsBinding["chat"]>(async () => ({
    ok: true as const,
    stream: stream(lines),
  }));
  const bucket = memoryBucket();
  const d: PrepDeps = { binding: { chat }, bucket, ...over };
  return { d, chat, bucket };
}

describe("prepWith (OPS-497)", () => {
  it("asks once with the tool, checks the answer and stores it as lead-prep/[id].json", async () => {
    const { d, chat, bucket } = deps();
    const res = await prepWith(d, {
      leadId: LEAD,
      input: { description: TEXT },
    });
    expect(res.ok).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
    const sent = chat.mock.calls[0][0] as { tools: { name: string }[] };
    expect(sent.tools.map((t) => t.name)).toEqual(["intake_prep"]);
    expect(bucket.put).toHaveBeenCalledTimes(1);
    const key = `${PREP_PREFIX}${LEAD}.json`;
    expect(key).toBe(prepKey(LEAD));
    const stored = JSON.parse(bucket.store.get(key) as string);
    expect(stored.likelyArea).toBe("car-accidents");
    expect(stored.dates).toEqual([{ quote: "2026-11-02", kind: "incident" }]);
    expect(typeof stored.createdAt).toBe("string");
  });

  it("stores an empty note when the model found nothing usable, so a retry does not ask again", async () => {
    const { d, bucket } = deps(
      {},
      answer({ likely_area: "unclear", dates: [] }),
    );
    const res = await prepWith(d, {
      leadId: LEAD,
      input: { description: "A neighbour's dog bit my hand." },
    });
    expect(res.ok).toBe(true);
    const stored = JSON.parse(bucket.store.get(prepKey(LEAD)) as string);
    expect(stored).toMatchObject({ likelyArea: null, dates: [] });
  });

  it("gives a made-up date nothing to stand on: it is dropped before it is stored", async () => {
    const { d, bucket } = deps(
      {},
      answer({
        likely_area: "unclear",
        dates: [{ quote: "June 5, 2025", kind: "incident" }],
      }),
    );
    await prepWith(d, { leadId: LEAD, input: { description: TEXT } });
    expect(JSON.parse(bucket.store.get(prepKey(LEAD)) as string).dates).toEqual(
      [],
    );
  });

  it("stores nothing and never throws on budget, a bad stream, no tool call, no binding, no bucket or a bad id", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const budget = deps({
        binding: {
          chat: async () => ({ ok: false as const, reason: "budget" }),
        },
      });
      expect(await prepWith(budget.d, { leadId: LEAD, input: {} })).toEqual({
        ok: false,
        reason: "budget",
      });
      expect(budget.bucket.put).not.toHaveBeenCalled();

      for (const lines of [
        [{ t: "tool", name: "intake_prep", input: {} }], // no end line
        [{ t: "error", v: "x" }, { t: "end" }],
        [{ t: "text", v: "I will write prose" }, { t: "end" }],
        [{ t: "tool", name: "other_tool", input: {} }, { t: "end" }],
      ]) {
        const x = deps({}, lines);
        const r = await prepWith(x.d, {
          leadId: LEAD,
          input: { description: TEXT },
        });
        expect(r.ok).toBe(false);
        expect(x.bucket.put).not.toHaveBeenCalled();
      }

      expect(
        (await prepWith(deps({ binding: null }).d, { leadId: LEAD, input: {} }))
          .ok,
      ).toBe(false);
      expect(
        (await prepWith(deps({ bucket: null }).d, { leadId: LEAD, input: {} }))
          .ok,
      ).toBe(false);
      expect((await prepWith(deps().d, { leadId: "../x", input: {} })).ok).toBe(
        false,
      );

      const boom = deps({
        binding: {
          chat: async () => {
            throw new Error("down");
          },
        },
      });
      expect((await prepWith(boom.d, { leadId: LEAD, input: {} })).ok).toBe(
        false,
      );

      // only a reason word is logged, never the text of the enquiry
      const logged = spy.mock.calls.flat().join(" ");
      expect(logged).not.toContain("2026-11-02");
    } finally {
      spy.mockRestore();
    }
  });

  it("never sends an email address or phone number to the model", async () => {
    const { d, chat } = deps();
    await prepWith(d, {
      leadId: LEAD,
      input: {
        description:
          "Mail me at ana@example.test or call 818-555-0199. Hit on 2026-11-02.",
      },
    });
    const sent = JSON.stringify(chat.mock.calls[0][0]);
    expect(sent).not.toContain("ana@example.test");
    expect(sent).not.toContain("555-0199");
  });
});

describe("readPrepStream", () => {
  it("takes the last intake_prep tool call and skips the meta line", async () => {
    expect(
      await readPrepStream(
        stream([
          { t: "meta", v: {} },
          { t: "tool", name: "intake_prep", input: { a: 1 } },
          { t: "tool", name: "intake_prep", input: { a: 2 } },
          { t: "end" },
        ]),
      ),
    ).toEqual({ a: 2 });
  });
});

describe("read and delete", () => {
  it("reads back what was stored, and deletes it", async () => {
    const { d, bucket } = deps();
    await prepWith(d, { leadId: LEAD, input: { description: TEXT } });
    const read = await readPrepWith(bucket, LEAD);
    expect(read?.dates).toHaveLength(1);
    expect(await deletePrepWith(bucket, LEAD)).toBe(true);
    expect(await readPrepWith(bucket, LEAD)).toBeNull();
  });
  it("reads null for a missing or unreadable file and false for a delete it cannot do", async () => {
    const bucket = memoryBucket();
    expect(await readPrepWith(bucket, LEAD)).toBeNull();
    bucket.store.set(prepKey(LEAD), "not json");
    expect(await readPrepWith(bucket, LEAD)).toBeNull();
    expect(await readPrepWith(null, LEAD)).toBeNull();
    const noDelete: DraftBucket = { put: bucket.put, get: bucket.get };
    expect(await deletePrepWith(noDelete, LEAD)).toBe(false);
    expect(await deletePrepWith(bucket, "../x")).toBe(false);
  });
});
