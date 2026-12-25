import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import type { D1Like } from "@/lib/db/d1Client";
import { addLead, count, repliesTestDb } from "@/test/replies-db";

import { listPending } from "./approvals";
import { combine, parseModelVerdict, readSort, sortFacts, sortLeadWith } from "./sorting";
import { sortByRules } from "./sorting-rules";

const NOW = new Date("2026-12-27T12:00:00Z");
function stream(text: string): ReadableStream<Uint8Array> {
  const lines = [{ t: "text", v: text }, { t: "end" }].map((l) => JSON.stringify(l)).join("\n") + "\n";
  return new Response(lines).body as ReadableStream<Uint8Array>;
}
const simple = { fullName: "Pat Example", email: "pat@gmail.com", description: "Rear ended yesterday.", locale: "en" };

describe("the model's answer", () => {
  it("is read from one line of JSON, closed lists only", () => {
    expect(parseModelVerdict('{"class":"simple","reasons":[]}')).toEqual({ class: "simple" });
    expect(parseModelVerdict('ok {"class":"important","reasons":["death","made_up","death"]}')).toEqual({ class: "important", reasons: ["death"] });
    expect(parseModelVerdict('{"class":"spam","reasons":["advertising"]}')).toEqual({ class: "spam", reason: "advertising" });
  });
  it("is nothing when it is not usable", () => {
    for (const text of ["", "simple", "{not json}", '{"class":"important","reasons":[]}', '{"class":"spam","reasons":["automated"]}', '{"class":"spam","reasons":[]}', '{"class":"urgent"}']) {
      expect(parseModelVerdict(text)).toBeNull();
    }
  });
});

describe("rules first, model second", () => {
  it("the rules' spam is final", () => {
    const rules = sortByRules({ ...simple, automated: true });
    expect(combine(rules, { class: "simple" })).toEqual({ class: "spam", reasons: ["automated"], source: "rules" });
  });
  it("the model adds reasons, it never removes one", () => {
    const rules = sortByRules({ ...simple, hasAttorney: true });
    expect(combine(rules, { class: "simple" })).toEqual({ class: "important", reasons: ["has_attorney"], source: "model" });
    expect(combine(rules, { class: "important", reasons: ["death", "has_attorney"] }).reasons).toEqual(["has_attorney", "death"]);
  });
  it("the model may call spam only when the rules found nothing", () => {
    expect(combine(sortByRules(simple), { class: "spam", reason: "advertising" })).toEqual({ class: "spam", reasons: ["advertising"], source: "model" });
    expect(combine(sortByRules({ ...simple, hasAttorney: true }), { class: "spam", reason: "advertising" })).toEqual({
      class: "important",
      reasons: ["has_attorney"],
      source: "rules",
    });
  });
  it("no model answer leaves the rules' verdict", () => {
    expect(combine(sortByRules(simple), null)).toEqual({ class: "simple", reasons: [], source: "rules" });
  });
  it("the facts sent to the model carry no name, address or number", () => {
    const facts = sortFacts({ ...simple, fullName: "Pat Example", email: "pat@gmail.com", description: "Call me at 818-555-0199 or pat@gmail.com about my crash." });
    expect(facts).not.toContain("Pat Example");
    expect(facts).not.toContain("pat@gmail.com");
    expect(facts).not.toContain("818-555-0199");
    expect(facts).toContain("crash");
  });
});

describe("sorting a stored enquiry", () => {
  let sqlite: DatabaseSync;
  let db: D1Like;
  beforeEach(() => {
    ({ sqlite, db } = repliesTestDb());
  });
  const deps = (over: Partial<Parameters<typeof sortLeadWith>[0]> = {}) => ({ db, binding: null, mode: "rules" as const, approvalQueue: true, ...over });
  const triage = (id: string) => sqlite.prepare("SELECT * FROM lead_triage WHERE lead_id = ?").get(id) as Record<string, unknown>;
  const status = (id: string) => (sqlite.prepare("SELECT status FROM leads WHERE id = ?").get(id) as { status: string }).status;

  it("spam: status spam, the reason stored, an audit entry, and it can be put back", async () => {
    const id = addLead(sqlite);
    const r = await sortLeadWith(deps(), id, { ...simple, fullName: "test" }, NOW);
    expect(r).toMatchObject({ class: "spam", reasons: ["test_entry"], source: "rules" });
    expect(status(id)).toBe("spam");
    expect(triage(id)).toMatchObject({ class: "spam", reasons: '["test_entry"]', approval: null });
    const audit = sqlite.prepare("SELECT diff FROM audit_log WHERE entity_id = ? AND action = 'sorted_spam'").get(id) as { diff: string };
    expect(JSON.parse(audit.diff)).toMatchObject({ reasons: ["test_entry"], statusChanged: true });

    // Reversible: a person sets it back, and sorting never moves it again.
    sqlite.prepare("UPDATE leads SET status = 'new' WHERE id = ?").run(id);
    await sortLeadWith(deps(), id, { ...simple, fullName: "test" }, NOW);
    expect(status(id)).toBe("new");
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'sorted_spam'", id)).toBe(1);
  });

  it("never moves an enquiry a person already worked", async () => {
    const id = addLead(sqlite, { status: "contacted" });
    await sortLeadWith(deps(), id, { ...simple, fullName: "test" }, NOW);
    expect(status(id)).toBe("contacted");
  });

  it("important: stored with its reasons and put in the approval queue", async () => {
    const id = addLead(sqlite);
    const r = await sortLeadWith(deps(), id, { ...simple, description: "My father died in the crash." }, NOW);
    expect(r).toMatchObject({ class: "important", reasons: ["death"], modelState: "off" });
    expect(status(id)).toBe("new");
    expect(triage(id)).toMatchObject({ class: "important", approval: "pending" });
    expect((await listPending(db)).map((p) => p.leadId)).toEqual([id]);
    expect(await readSort(db, id)).toMatchObject({ class: "important", reasons: ["death"] });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'lead_sorted'", id)).toBe(1);
  });

  it("with the approval queue off, an important enquiry is stored but not queued", async () => {
    const id = addLead(sqlite);
    await sortLeadWith(deps({ approvalQueue: false }), id, { ...simple, hasAttorney: true }, NOW);
    expect(triage(id)).toMatchObject({ class: "important", approval: null });
    expect(await listPending(db)).toEqual([]);
  });

  it("simple: stored, not queued, status untouched", async () => {
    const id = addLead(sqlite);
    expect(await sortLeadWith(deps(), id, simple, NOW)).toMatchObject({ class: "simple", reasons: [] });
    expect(triage(id)).toMatchObject({ class: "simple", approval: null });
    expect(status(id)).toBe("new");
  });

  it("asks the model after the rules, and not at all when the rules said spam", async () => {
    const draft = vi.fn(async () => ({ ok: true, stream: stream('{"class":"important","reasons":["government"]}') }));
    const binding = { chat: draft } as never;
    const a = addLead(sqlite);
    const r = await sortLeadWith(deps({ mode: "on", binding }), a, simple, NOW);
    expect(r).toMatchObject({ class: "important", reasons: ["government"], source: "model" });
    expect(draft).toHaveBeenCalledTimes(1);
    const b = addLead(sqlite);
    await sortLeadWith(deps({ mode: "on", binding }), b, { ...simple, automated: true }, NOW);
    expect(draft).toHaveBeenCalledTimes(1);
  });

  it("a model that fails leaves the rules' verdict", async () => {
    const binding = { chat: vi.fn(async () => { throw new Error("down"); }) } as never;
    const id = addLead(sqlite);
    const r = await sortLeadWith(deps({ mode: "on", binding }), id, { ...simple, hasAttorney: true }, NOW);
    expect(r).toMatchObject({ class: "important", reasons: ["has_attorney"], source: "rules" });
    expect(r?.modelState).not.toBe("ok");
  });

  it("is sorted once: a second run returns the stored result", async () => {
    const id = addLead(sqlite);
    await sortLeadWith(deps(), id, { ...simple, hasAttorney: true }, NOW);
    const again = await sortLeadWith(deps(), id, simple, NOW);
    expect(again).toMatchObject({ class: "important", reasons: ["has_attorney"] });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM lead_triage")).toBe(1);
  });
});
