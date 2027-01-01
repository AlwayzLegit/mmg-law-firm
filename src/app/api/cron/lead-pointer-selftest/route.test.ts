import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deps: vi.fn(),
  rate: vi.fn(),
  draftWith: vi.fn(),
  draftDeps: vi.fn(),
  vapid: vi.fn(),
  pushOn: vi.fn(),
  store: vi.fn(),
  after: vi.fn(),
  record: vi.fn(),
  betterAuth: vi.fn(),
  signInSelftest: vi.fn(),
}));
// OPS-813: the sign-in link case reads Better Auth and runs the selftest; both are replaced here.
vi.mock("@/lib/auth/better", () => ({ getBetterAuth: mocks.betterAuth }));
vi.mock("@/lib/auth/signin-selftest", () => ({ runSignInLinkSelftest: mocks.signInSelftest }));
// OPS-728: the route schedules its after-response draft; here the task is kept, then run by the test.
vi.mock("@/lib/after-response", () => ({ runAfterResponse: mocks.after }));
vi.mock("@/lib/leads/lead-events", () => ({
  recordDraftEvent: mocks.record,
}));
vi.mock("@/lib/push/site", () => ({
  DESK_NAME: "Test Desk",
  vapidFromEnv: mocks.vapid,
  pushAlertsOn: mocks.pushOn,
  deviceStore: mocks.store,
}));
vi.mock("@/lib/leads/drafts", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/leads/drafts")>(
      "@/lib/leads/drafts",
    );
  return {
    ...actual,
    draftWith: mocks.draftWith,
    realDraftDeps: mocks.draftDeps,
  };
});
vi.mock("@/lib/leads/pointer", async () => {
  const actual = await vi.importActual<typeof import("@/lib/leads/pointer")>(
    "@/lib/leads/pointer",
  );
  return { ...actual, realDeps: mocks.deps };
});
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rate }));

import { generateVapidKeys } from "@/lib/push/webpush";
import { memoryDeviceStore } from "@/lib/push/subscriptions";

import { POST } from "./route";
import * as routeModule from "./route";

// POST takes the request (the route reads an optional JSON body); a bare POST has none.
const plain = () =>
  new Request(
    "https://staging.mmg-lawfirm.com/api/cron/lead-pointer-selftest",
    {
      method: "POST",
    },
  );

function deps(
  createLead: (input: unknown) => Promise<unknown>,
  rehearsal = true,
) {
  return {
    binding: { createLead, updateLead: vi.fn() },
    siteBase: "https://staging.mmg-lawfirm.com",
    rehearsal,
    record: vi.fn(),
  };
}

afterEach(() => vi.clearAllMocks());

describe("POST /api/cron/lead-pointer-selftest", () => {
  it("answers 404 where LEADS_REHEARSAL is not on (production)", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn(), false));
    const res = await POST(plain());
    expect(res.status).toBe(404);
  });

  it("sends one rehearsal pointer and answers ok with the page id", async () => {
    const createLead = vi.fn(async () => ({ ok: true, pageId: "page-9" }));
    mocks.deps.mockReturnValue(deps(createLead));
    mocks.rate.mockResolvedValue({ allowed: true });
    const res = await POST(plain());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pageId: "page-9" });
    expect(createLead).toHaveBeenCalledTimes(1);
    const input = (createLead.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect(input).toMatchObject({
      source: "Form",
      kind: "selftest",
      rehearsal: true,
    });
    expect(String(input.siteRef)).toMatch(/^selftest-[0-9a-f]{8}$/);
  });

  it("answers 429 over three an hour, 503 with no binding, 502 on a refusal or a throw", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn()));
    mocks.rate.mockResolvedValue({ allowed: false });
    expect((await POST(plain())).status).toBe(429);

    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.deps.mockReturnValue({ ...deps(vi.fn()), binding: null });
    expect((await POST(plain())).status).toBe(503);

    mocks.deps.mockReturnValue(
      deps(vi.fn(async () => ({ ok: false, reason: "bad" }))),
    );
    const refused = await POST(plain());
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ ok: false, reason: "bad" });

    mocks.deps.mockReturnValue(
      deps(
        vi.fn(async () => {
          throw new Error("x");
        }),
      ),
    );
    expect((await POST(plain())).status).toBe(502);
  });

  it("exports POST and route config only (no GET: other methods answer 405)", () => {
    expect(Object.keys(routeModule).sort()).toEqual([
      "POST",
      "dynamic",
      "runtime",
    ]);
  });

  describe("the reply-draft case (OPS-379)", () => {
    const draftRequest = (body: unknown = { case: "reply-draft" }) =>
      new Request(
        "https://staging.mmg-lawfirm.com/api/cron/lead-pointer-selftest",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );

    it("sends one rehearsal pointer, drafts for a made-up enquiry on the same row, and answers ok with the page id and length", async () => {
      const createLead = vi.fn(async () => ({ ok: true, pageId: "page-7" }));
      mocks.deps.mockReturnValue(deps(createLead));
      mocks.rate.mockResolvedValue({ allowed: true });
      mocks.draftDeps.mockResolvedValue({ marker: "deps" });
      mocks.draftWith.mockResolvedValue({ ok: true, chars: 321 });
      const res = await POST(draftRequest());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        pageId: "page-7",
        chars: 321,
      });
      expect(mocks.rate).toHaveBeenCalledWith("reply-draft-selftest", 3);
      expect(createLead).toHaveBeenCalledTimes(1);
      const siteRef = String(
        ((createLead.mock.calls[0] as unknown[])[0] as { siteRef: string })
          .siteRef,
      );
      expect(siteRef).toMatch(/^selftest-[0-9a-f]{8}$/);
      const [passedDeps, subject] = mocks.draftWith.mock.calls[0] as [
        unknown,
        { leadId: string; facts: string },
      ];
      expect(passedDeps).toEqual({ marker: "deps" });
      expect(subject.leadId).toBe(siteRef);
      // an ordinary enquiry: one that says it is a test would rightly get no draft
      expect(subject.facts).toContain("City: glendale");
      expect(subject.facts).not.toMatch(/rehearsal|\btest (?:entry|enquiry)/i);
      expect(subject.facts).not.toMatch(/@|\d{3}-\d{4}/);
    });

    it("schedules exactly one after-response draft for a second made-up id, with no board row to move, and records its outcome (OPS-728)", async () => {
      const createLead = vi.fn(async () => ({ ok: true, pageId: "page-7" }));
      mocks.deps.mockReturnValue(deps(createLead));
      mocks.rate.mockResolvedValue({ allowed: true });
      const leadsBinding = { createLead: vi.fn(), updateLead: vi.fn() };
      mocks.draftDeps.mockResolvedValue({
        binding: { chat: vi.fn() },
        bucket: { put: vi.fn() },
        leads: { binding: leadsBinding },
      });
      mocks.draftWith.mockResolvedValue({ ok: true, chars: 321 });

      const res = await POST(draftRequest());
      // the answer is as it was, and the second draft has not run yet: it waits for the response
      expect(await res.json()).toEqual({
        ok: true,
        pageId: "page-7",
        chars: 321,
      });
      expect(mocks.after).toHaveBeenCalledTimes(1);
      expect(mocks.after.mock.calls[0]![0]).toBe("reply-draft-selftest-after");
      expect(mocks.draftWith).toHaveBeenCalledTimes(1);

      const task = mocks.after.mock.calls[0]![1] as () => Promise<void>;
      await task();
      expect(mocks.draftWith).toHaveBeenCalledTimes(3);
      const [afterDeps, afterSubject] = mocks.draftWith.mock.calls[1] as [
        { leads: { binding: unknown }; binding: unknown },
        { leadId: string; facts: string },
      ];
      const first = mocks.draftWith.mock.calls[0]![1] as { leadId: string };
      expect(afterSubject.leadId).toMatch(/^selftest-after-[0-9a-f]{8}$/);
      expect(afterSubject.leadId).not.toBe(first.leadId);
      // the plainest real enquiry: no matter and no city for the draft to name
      expect(afterSubject.facts).not.toMatch(/^(?:City|Matter): /m);
      const noteSubject = mocks.draftWith.mock.calls[2]![1] as {
        leadId: string;
        facts: string;
      };
      expect(noteSubject.leadId).toMatch(/^selftest-note-[0-9a-f]{8}$/);
      expect(noteSubject.facts).toContain("Not a real person");
      expect(afterDeps.leads.binding).toBeNull();
      expect(afterDeps.binding).toBeDefined();
      expect(mocks.record).toHaveBeenCalledWith(afterSubject.leadId, null);
      // nothing went to the Leads board for it: only the one pointer of the request
      expect(createLead).toHaveBeenCalledTimes(1);
    });

    it("records draft-failed with the reason word when the after-response draft fails, and the answer stays the same", async () => {
      mocks.deps.mockReturnValue(
        deps(vi.fn(async () => ({ ok: true, pageId: "page-7" }))),
      );
      mocks.rate.mockResolvedValue({ allowed: true });
      mocks.draftDeps.mockResolvedValue({ leads: { binding: null } });
      mocks.draftWith
        .mockResolvedValueOnce({ ok: true, chars: 10 })
        .mockResolvedValueOnce({ ok: false, reason: "no text: no end" });
      const res = await POST(draftRequest());
      expect(await res.json()).toEqual({
        ok: true,
        pageId: "page-7",
        chars: 10,
      });
      await (mocks.after.mock.calls[0]![1] as () => Promise<void>)();
      expect(mocks.record).toHaveBeenCalledWith(
        expect.stringMatching(/^selftest-after-[0-9a-f]{8}$/),
        "no text: no end",
      );
    });

    it.each(["no reply needed", "rule: staff note"])(
      "records no reply to the test entry as the right answer, not a failure (%s)",
      async (reason) => {
        mocks.deps.mockReturnValue(
          deps(vi.fn(async () => ({ ok: true, pageId: "page-7" }))),
        );
        mocks.rate.mockResolvedValue({ allowed: true });
        mocks.draftDeps.mockResolvedValue({ leads: { binding: null } });
        mocks.draftWith
          .mockResolvedValueOnce({ ok: true, chars: 10 })
          .mockResolvedValueOnce({ ok: true, chars: 10 })
          .mockResolvedValueOnce({ ok: false, reason });
        await POST(draftRequest());
        await (mocks.after.mock.calls[0]![1] as () => Promise<void>)();
        expect(mocks.record).toHaveBeenCalledWith(
          expect.stringMatching(/^selftest-note-[0-9a-f]{8}$/),
          "no reply needed",
        );
      },
    );

    it("schedules nothing for the pointer case or when the pointer is refused", async () => {
      mocks.rate.mockResolvedValue({ allowed: true });
      mocks.deps.mockReturnValue(
        deps(vi.fn(async () => ({ ok: true, pageId: "page-9" }))),
      );
      await POST(plain());
      mocks.deps.mockReturnValue(
        deps(vi.fn(async () => ({ ok: false, reason: "bad" }))),
      );
      await POST(draftRequest());
      expect(mocks.after).not.toHaveBeenCalled();
    });

    it("answers 502 with the reason when no draft was made, and drafts nothing when the pointer is refused", async () => {
      mocks.rate.mockResolvedValue({ allowed: true });
      mocks.deps.mockReturnValue(
        deps(vi.fn(async () => ({ ok: true, pageId: "page-8" }))),
      );
      mocks.draftWith.mockResolvedValue({ ok: false, reason: "budget" });
      const none = await POST(draftRequest());
      expect(none.status).toBe(502);
      expect(await none.json()).toEqual({ ok: false, reason: "budget" });

      mocks.draftWith.mockClear();
      mocks.deps.mockReturnValue(
        deps(vi.fn(async () => ({ ok: false, reason: "bad" }))),
      );
      expect((await POST(draftRequest())).status).toBe(502);
      expect(mocks.draftWith).not.toHaveBeenCalled();
    });

    it("keeps the pointer case for a missing or other body, and answers 404 off staging", async () => {
      mocks.rate.mockResolvedValue({ allowed: true });
      const createLead = vi.fn(async () => ({ ok: true, pageId: "page-9" }));
      mocks.deps.mockReturnValue(deps(createLead));
      for (const body of [undefined, { case: "other" }, "x"]) {
        const res = await POST(
          body === undefined ? plain() : draftRequest(body),
        );
        expect(await res.json()).toEqual({ ok: true, pageId: "page-9" });
      }
      expect(mocks.draftWith).not.toHaveBeenCalled();
      expect(mocks.rate).toHaveBeenCalledWith("lead-pointer-selftest", 3);

      mocks.deps.mockReturnValue(deps(vi.fn(), false));
      expect((await POST(draftRequest())).status).toBe(404);
    });
  });

  describe("the draft-approval case (OPS-496)", () => {
    const approvalRequest = () =>
      new Request(
        "https://staging.mmg-lawfirm.com/api/cron/lead-pointer-selftest",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ case: "draft-approval" }),
        },
      );
    function bucket() {
      const store = new Map<string, string>();
      return {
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
    }

    it("runs the real decision code with a counting sender and answers the 8 values", async () => {
      const createLead = vi.fn();
      mocks.deps.mockReturnValue(deps(createLead));
      mocks.rate.mockResolvedValue({ allowed: true });
      const b = bucket();
      mocks.draftDeps.mockResolvedValue({ bucket: b });
      const res = await POST(approvalRequest());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        before: 0,
        send: 1,
        same: true,
        again: 0,
        edit: 1,
        edited: true,
        drop: 0,
        audit: 3,
      });
      expect(mocks.rate).toHaveBeenCalledWith("draft-approval-selftest", 3);
      // no pointer, no model call, and the three made-up objects are deleted again
      expect(createLead).not.toHaveBeenCalled();
      expect(mocks.draftWith).not.toHaveBeenCalled();
      expect(b.store.size).toBe(0);
      expect(b.delete).toHaveBeenCalledTimes(3);
      for (const [k] of b.put.mock.calls) {
        expect(k).toMatch(/^lead-drafts\/selftest-[0-9a-f]{8}\.json$/);
      }
    });

    it("answers 404 off staging, 429 over the cap and 503 without a bucket", async () => {
      mocks.deps.mockReturnValue(deps(vi.fn(), false));
      expect((await POST(approvalRequest())).status).toBe(404);

      mocks.deps.mockReturnValue(deps(vi.fn()));
      mocks.rate.mockResolvedValue({ allowed: false });
      expect((await POST(approvalRequest())).status).toBe(429);

      mocks.rate.mockResolvedValue({ allowed: true });
      mocks.draftDeps.mockResolvedValue({ bucket: null });
      const res = await POST(approvalRequest());
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, reason: "no bucket" });
    });
  });
  describe("the phone-alert case (OPS-495)", () => {
    const alertRequest = () =>
      new Request(
        "https://staging.mmg-lawfirm.com/api/cron/lead-pointer-selftest",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ case: "phone-alert" }),
        },
      );

    it("signs, encrypts and decrypts one alert, and round trips the device store", async () => {
      mocks.deps.mockReturnValue(deps(vi.fn()));
      mocks.rate.mockResolvedValue({ allowed: true });
      mocks.vapid.mockResolvedValue({
        ...(await generateVapidKeys()),
        subject: "https://staging.mmg-lawfirm.com",
      });
      mocks.pushOn.mockResolvedValue(true);
      const store = memoryDeviceStore();
      mocks.store.mockResolvedValue(store);
      const res = await POST(alertRequest());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        keys: true,
        switchOn: true,
        status: "ok",
        signed: true,
        decrypted: true,
        audit: 1,
        store: true,
      });
      expect(store.rows.size).toBe(0);
      expect(mocks.rate).toHaveBeenCalledWith("phone-alert-selftest", 3);
    });

    it("says so when the keys are missing or the switch is off, and holds no key", async () => {
      mocks.deps.mockReturnValue(deps(vi.fn()));
      mocks.rate.mockResolvedValue({ allowed: true });
      mocks.vapid.mockResolvedValue(null);
      mocks.pushOn.mockResolvedValue(false);
      mocks.store.mockResolvedValue(memoryDeviceStore());
      const res = await POST(alertRequest());
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, keys: false, switchOn: false, status: "off" });
      expect(JSON.stringify(body)).not.toMatch(/privateKey|publicKey|endpoint/);
    });

    it("is not offered on production", async () => {
      mocks.deps.mockReturnValue(deps(vi.fn(), false));
      const res = await POST(alertRequest());
      expect(res.status).toBe(404);
      expect(mocks.vapid).not.toHaveBeenCalled();
    });
  });
});

// OPS-497: the intake prep rehearsal runs the real prepWith with a fake binding and bucket.
describe("the intake-prep case (OPS-497)", () => {
  const prepRequest = () =>
    new Request(
      "https://staging.mmg-lawfirm.com/api/cron/lead-pointer-selftest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ case: "intake-prep" }),
      },
    );
  function bucket() {
    const store = new Map<string, string>();
    return {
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
  }
  /** A model that reads the one user message and quotes any date it can see, like a good model. */
  function binding(makeUpDate = false) {
    return {
      chat: vi.fn(async (input: unknown) => {
        const text = (input as { messages: { content: string }[] }).messages[0]
          .content;
        const dates: { quote: string; kind: string }[] = [];
        if (text.includes("2026-11-02"))
          dates.push({ quote: "2026-11-02", kind: "incident" });
        if (text.includes("December 20"))
          dates.push({ quote: "December 20", kind: "deadline they mention" });
        if (makeUpDate) dates.push({ quote: "June 5, 2025", kind: "incident" });
        const lines = [
          {
            t: "tool",
            name: "intake_prep",
            input: { likely_area: "car-accidents", dates },
          },
          { t: "end" },
        ];
        return {
          ok: true as const,
          stream: new Response(lines.map((l) => JSON.stringify(l)).join("\n"))
            .body as ReadableStream<Uint8Array>,
        };
      }),
    };
  }

  it("rehearses two made-up enquiries, reads them back, deletes them and answers the values", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn()));
    mocks.rate.mockResolvedValue({ allowed: true });
    const b = bucket();
    const bind = binding();
    mocks.draftDeps.mockResolvedValue({ bucket: b, binding: bind });
    const res = await POST(prepRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      likelyA: "car-accidents",
      datesA: 2,
      verbatimA: true,
      datesB: 0,
      openItems: 6,
      stored: true,
      deleted: true,
    });
    expect(mocks.rate).toHaveBeenCalledWith("intake-prep-selftest", 3);
    expect(bind.chat).toHaveBeenCalledTimes(2);
    expect(b.store.size).toBe(0);
    for (const [k] of b.put.mock.calls) {
      expect(k).toMatch(/^lead-prep\/selftest-[0-9a-f]{8}\.json$/);
    }
    // no pointer and no reply draft
    expect(mocks.draftWith).not.toHaveBeenCalled();
  });

  it("answers ok with datesB 0 even when a model invents a date, because the check drops it", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn()));
    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.draftDeps.mockResolvedValue({
      bucket: bucket(),
      binding: binding(true),
    });
    const res = await POST(prepRequest());
    expect(res.status).toBe(200);
    expect((await res.json()).datesB).toBe(0);
  });

  it("answers 404 off staging, 429 over the cap, 503 without a bucket or binding, 502 when the model fails", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn(), false));
    expect((await POST(prepRequest())).status).toBe(404);

    mocks.deps.mockReturnValue(deps(vi.fn()));
    mocks.rate.mockResolvedValue({ allowed: false });
    expect((await POST(prepRequest())).status).toBe(429);

    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.draftDeps.mockResolvedValue({ bucket: null, binding: binding() });
    expect((await POST(prepRequest())).status).toBe(503);
    mocks.draftDeps.mockResolvedValue({ bucket: bucket(), binding: null });
    expect((await POST(prepRequest())).status).toBe(503);

    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = bucket();
    mocks.draftDeps.mockResolvedValue({
      bucket: b,
      binding: { chat: async () => ({ ok: false as const, reason: "budget" }) },
    });
    const res = await POST(prepRequest());
    spy.mockRestore();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, reason: "budget" });
    expect(b.store.size).toBe(0);
  });
});

describe("POST /api/cron/lead-pointer-selftest, case sign-in-link (OPS-813)", () => {
  const asked = () =>
    new Request("https://staging.mmg-lawfirm.com/api/cron/lead-pointer-selftest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ case: "sign-in-link" }),
    });
  const yes = {
    ok: true,
    neutral: true,
    forward: true,
    signedIn: true,
    reuseRefused: true,
    olderRefused: true,
    expiredRefused: true,
    noOnboarding: true,
    audited: true,
  };

  function betterAuth(createSession = vi.fn(async () => ({ id: "s1" }))) {
    const db = { prepare: vi.fn() };
    mocks.betterAuth.mockResolvedValue({
      db,
      auth: { $context: Promise.resolve({ internalAdapter: { createSession } }) },
    });
    return { db, createSession };
  }

  it("answers 404 where LEADS_REHEARSAL is not on, and never touches the database", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn(), false));
    expect((await POST(asked())).status).toBe(404);
    expect(mocks.betterAuth).not.toHaveBeenCalled();
  });

  it("runs the selftest against the real database and answers yes or no per part", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn()));
    mocks.rate.mockResolvedValue({ allowed: true });
    const { db, createSession } = betterAuth();
    mocks.signInSelftest.mockImplementation(async (d: { createSession: (id: string) => Promise<boolean> }) => {
      expect(await d.createSession("u9")).toBe(true);
      return yes;
    });
    const res = await POST(asked());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(yes);
    expect(mocks.signInSelftest).toHaveBeenCalledWith(expect.objectContaining({ db }));
    expect(createSession).toHaveBeenCalledWith("u9");
    expect(mocks.rate).toHaveBeenCalledWith("sign-in-link-selftest", 3);
  });

  it("answers 502 when a part fails, 429 over three an hour, and 502 on a throw", async () => {
    mocks.deps.mockReturnValue(deps(vi.fn()));
    mocks.rate.mockResolvedValue({ allowed: true });
    betterAuth();
    mocks.signInSelftest.mockResolvedValue({ ...yes, ok: false, signedIn: false });
    const failed = await POST(asked());
    expect(failed.status).toBe(502);
    expect((await failed.json()).signedIn).toBe(false);

    mocks.rate.mockResolvedValue({ allowed: false });
    expect((await POST(asked())).status).toBe(429);

    mocks.rate.mockResolvedValue({ allowed: true });
    mocks.betterAuth.mockRejectedValue(new Error("no D1 binding"));
    const threw = await POST(asked());
    expect(threw.status).toBe(502);
    expect(await threw.json()).toEqual({ ok: false, reason: "sign-in link selftest failed" });
  });
});
