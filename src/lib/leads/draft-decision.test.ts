import { describe, expect, it, vi } from "vitest";

import {
  NO_OPEN_DRAFT,
  decideDraftWith,
  recordDraftSentWith,
  type DraftAuditEntry,
} from "./draft-decision";
import { draftKey, readStoredDraftWith, type DraftBucket } from "./drafts";

const LEAD = "11111111-1111-4111-8111-111111111111";
const STORED =
  "Hello, thank you for writing to us. When is a good time to talk?";

function memoryBucket(
  open = true,
): DraftBucket & { store: Map<string, string> } {
  const store = new Map<string, string>();
  if (open) {
    store.set(
      draftKey(LEAD),
      JSON.stringify({ body: STORED, createdAt: "t", usedAt: null }),
    );
  }
  return {
    store,
    put: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    get: vi.fn(async (k: string) =>
      store.has(k) ? { text: async () => store.get(k) as string } : null,
    ),
  };
}

function setup(over: { open?: boolean; ok?: boolean } = {}) {
  const bucket = memoryBucket(over.open ?? true);
  const sent: string[] = [];
  const audits: DraftAuditEntry[] = [];
  const deps = {
    bucket,
    send: vi.fn(async (_id: string, body: string) => {
      sent.push(body);
      return over.ok === false
        ? { ok: false as const, error: "Email failed to send." }
        : { ok: true as const };
    }),
    audit: (e: DraftAuditEntry) => {
      audits.push(e);
    },
  };
  return { deps, bucket, sent, audits };
}
const input = (over: Record<string, unknown> = {}) => ({
  leadId: LEAD,
  actorId: "admin-1",
  action: "send" as const,
  ...over,
});

describe("decideDraftWith (OPS-496)", () => {
  it("sends nothing and says so when there is no draft", async () => {
    const { deps, sent, audits } = setup({ open: false });
    expect(await decideDraftWith(deps, input())).toEqual({
      ok: false,
      error: "No open draft",
    });
    expect(sent).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("sends nothing for a draft that was already used", async () => {
    const { deps, bucket, sent } = setup();
    bucket.store.set(
      draftKey(LEAD),
      JSON.stringify({ body: STORED, createdAt: "t", usedAt: "u" }),
    );
    expect((await decideDraftWith(deps, input())).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it("sends exactly the stored text when sent unchanged, retires it with who and how, and logs once", async () => {
    const { deps, bucket, sent, audits } = setup();
    expect(await decideDraftWith(deps, input())).toEqual({
      ok: true,
      outcome: "sent",
    });
    expect(sent).toEqual([STORED]);
    const kept = await readStoredDraftWith(bucket, LEAD);
    expect(kept).toMatchObject({ usedBy: "admin-1", outcome: "sent" });
    expect(kept?.usedAt).not.toBeNull();
    expect(audits).toEqual([
      {
        action: "reply_draft_sent",
        diff: { outcome: "sent", edited: false },
      },
    ]);
  });

  it("a second press sends nothing", async () => {
    const { deps, sent } = setup();
    await decideDraftWith(deps, input());
    const again = await decideDraftWith(deps, input());
    expect(again).toEqual({ ok: false, error: "No open draft" });
    expect(sent).toHaveLength(1);
  });

  it("sends the edited text, trimmed, as sent-edited", async () => {
    const { deps, bucket, sent, audits } = setup();
    expect(
      await decideDraftWith(deps, input({ editedBody: "  A new text.  " })),
    ).toEqual({ ok: true, outcome: "sent-edited" });
    expect(sent).toEqual(["A new text."]);
    expect((await readStoredDraftWith(bucket, LEAD))?.outcome).toBe(
      "sent-edited",
    );
    expect(audits[0].diff).toEqual({ outcome: "sent-edited", edited: true });
  });

  it("an edited text equal to the stored one counts as sent", async () => {
    const { deps, audits } = setup();
    expect(
      await decideDraftWith(deps, input({ editedBody: ` ${STORED} ` })),
    ).toEqual({ ok: true, outcome: "sent" });
    expect(audits[0].diff.edited).toBe(false);
  });

  it("refuses an empty or over-long text and sends nothing", async () => {
    const { deps, sent } = setup();
    for (const editedBody of ["   ", "x".repeat(2001)]) {
      const r = await decideDraftWith(deps, input({ editedBody }));
      expect(r.ok).toBe(false);
    }
    expect(sent).toEqual([]);
  });

  it("a failed send retires nothing and logs nothing, so the draft can be tried again", async () => {
    const { deps, bucket, audits } = setup({ ok: false });
    expect(await decideDraftWith(deps, input())).toEqual({
      ok: false,
      error: "Email failed to send.",
    });
    expect((await readStoredDraftWith(bucket, LEAD))?.usedAt).toBeNull();
    expect(audits).toEqual([]);
  });

  it("a drop sends nothing, retires with outcome dropped and logs reply_draft_dropped", async () => {
    const { deps, bucket, sent, audits } = setup();
    expect(await decideDraftWith(deps, input({ action: "dropped" }))).toEqual({
      ok: true,
      outcome: "dropped",
    });
    expect(sent).toEqual([]);
    expect(await readStoredDraftWith(bucket, LEAD)).toMatchObject({
      usedBy: "admin-1",
      outcome: "dropped",
    });
    expect(audits).toEqual([
      {
        action: "reply_draft_dropped",
        diff: { outcome: "dropped", edited: false },
      },
    ]);
  });

  it("puts no message text in the audit entry", async () => {
    const { deps, audits } = setup();
    await decideDraftWith(deps, input({ editedBody: "Secret words here." }));
    expect(JSON.stringify(audits)).not.toMatch(/Secret|Hello/);
  });
});

describe("a note to the staff that an older version kept as a draft", () => {
  it("is never sent, as it is or edited", async () => {
    const { deps, bucket, sent, audits } = setup();
    bucket.store.set(
      draftKey(LEAD),
      JSON.stringify({
        body: "I have not drafted a reply. For the intake team: remove this lead.",
        createdAt: "t",
        usedAt: null,
      }),
    );
    for (const editedBody of [undefined, "Hello, when can we call you?"]) {
      expect(
        await decideDraftWith(deps, {
          leadId: LEAD,
          actorId: "admin-1",
          action: "send",
          editedBody,
        }),
      ).toEqual({ ok: false, error: NO_OPEN_DRAFT });
    }
    expect(sent).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });
});

describe("recordDraftSentWith (the compose path, OPS-496)", () => {
  it("retires the draft after a message went out, as sent-edited when the text differs", async () => {
    const { bucket, audits } = setup();
    expect(
      await recordDraftSentWith(
        { bucket, audit: (e) => audits.push(e) },
        { leadId: LEAD, actorId: "admin-1", sentBody: "Changed text." },
      ),
    ).toBe(true);
    expect(await readStoredDraftWith(bucket, LEAD)).toMatchObject({
      usedBy: "admin-1",
      outcome: "sent-edited",
    });
    expect(audits[0].diff).toEqual({ outcome: "sent-edited", edited: true });
  });

  it("records sent when the text is the draft, and does nothing when there is no open draft", async () => {
    const a = setup();
    await recordDraftSentWith(
      { bucket: a.bucket, audit: (e) => a.audits.push(e) },
      { leadId: LEAD, actorId: "admin-1", sentBody: STORED },
    );
    expect(a.audits[0].diff.outcome).toBe("sent");
    const b = setup({ open: false });
    expect(
      await recordDraftSentWith(
        { bucket: b.bucket, audit: (e) => b.audits.push(e) },
        { leadId: LEAD, actorId: "admin-1", sentBody: STORED },
      ),
    ).toBe(false);
    expect(b.audits).toEqual([]);
  });
});
