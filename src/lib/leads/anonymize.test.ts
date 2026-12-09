import { describe, expect, it } from "vitest";

import {
  ANONYMIZED_LEAD_FIELDS,
  DELETED_NAME,
  DELETED_TEXT,
  anonymizeLeadWith,
  type AnonymizeClient,
  type AnonymizeQuery,
} from "./anonymize";

const LEAD = "11111111-1111-4111-8111-111111111111";
const DUPE = "22222222-2222-4222-8222-222222222222";

type Call = { table: string; op: string; values?: unknown; filters: unknown[][] };

function fakeDb(opts: { dupes?: string[]; failOn?: string } = {}) {
  const calls: Call[] = [];
  const client: AnonymizeClient = {
    from(table) {
      const make = (call: Call) => {
        calls.push(call);
        const q: AnonymizeQuery = {
          eq(column, value) {
            call.filters.push(["eq", column, value]);
            return q;
          },
          in(column, values) {
            call.filters.push(["in", column, [...values]]);
            return q;
          },
          then(ok, bad) {
            const error = opts.failOn === table ? { message: "refused" } : null;
            const data =
              call.op === "select" ? (opts.dupes ?? []).map((id) => ({ id })) : null;
            return Promise.resolve({ data, error }).then(ok, bad);
          },
        };
        return q;
      };
      return {
        select: () => make({ table, op: "select", filters: [] }),
        update: (values) => make({ table, op: "update", values, filters: [] }),
      };
    },
  };
  return { client, calls };
}

// Audit MMG-M19: the owner's "delete personal data" action.
describe("anonymizeLeadWith", () => {
  it("blanks the lead, its merged duplicates, notes, messages and task titles", async () => {
    const { client, calls } = fakeDb({ dupes: [DUPE] });
    expect(await anonymizeLeadWith(client, LEAD)).toEqual({ ok: true, leads: 2 });

    expect(calls[0]).toEqual({
      table: "leads",
      op: "select",
      filters: [["eq", "merged_into", LEAD]],
    });
    const updates = calls.slice(1);
    expect(updates.map((c) => c.table)).toEqual([
      "leads",
      "lead_notes",
      "lead_messages",
      "tasks",
    ]);
    expect(updates[0].filters).toEqual([["in", "id", [LEAD, DUPE]]]);
    for (const c of updates.slice(1)) {
      expect(c.filters).toEqual([["in", "lead_id", [LEAD, DUPE]]]);
    }
    expect(updates[0].values).toMatchObject({
      full_name: DELETED_NAME,
      email: null,
      phone: "",
      description: null,
      consent_ip: null,
      user_agent: null,
      intake: {},
    });
    expect(updates[1].values).toEqual({ body: DELETED_TEXT });
    expect(updates[2].values).toEqual({ body: DELETED_TEXT, subject: null });
    expect(updates[3].values).toEqual({ title: DELETED_TEXT });
  });

  it("keeps the status, dates, area and the row itself", () => {
    for (const kept of ["id", "status", "created_at", "practice_area_id", "county_id", "tags"]) {
      expect(ANONYMIZED_LEAD_FIELDS).not.toHaveProperty(kept);
    }
  });

  it("stops at the first refused step and names the table, never throwing", async () => {
    const { client, calls } = fakeDb({ failOn: "lead_notes" });
    expect(await anonymizeLeadWith(client, LEAD)).toEqual({
      ok: false,
      error: "lead_notes: refused",
    });
    expect(calls.map((c) => c.table)).toEqual(["leads", "leads", "lead_notes"]);
  });
});
