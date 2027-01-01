import { describe, expect, it } from "vitest";

import { draftKey, type DraftBucket } from "./drafts";
import { eventKey, type EventBucket } from "./lead-events";
import { noDraftSentence, noDraftWhyWith } from "./no-draft";

const LEAD = "11111111-1111-4111-8111-111111111111";
const MADE = "2027-01-01T23:59:50.000Z";

function bucket(objects: Record<string, unknown> = {}) {
  const b = {
    put: async () => undefined,
    get: async (k: string) =>
      k in objects ? { text: async () => JSON.stringify(objects[k]) } : null,
    list: async () => ({ objects: [], truncated: false }),
  } satisfies DraftBucket & EventBucket;
  return { drafts: b, events: b };
}
const failed = (reason: string, day = MADE) => ({
  [eventKey("draft-failed", LEAD, new Date(day))]: { reason },
});
const why = (objects: Record<string, unknown>) =>
  noDraftWhyWith(bucket(objects), LEAD, MADE);

describe("noDraftWhy, what staff read when there is no reply draft", () => {
  it("says the assistant read it as a test or an advert", async () => {
    for (const reason of ["no reply needed", "rule: staff note"])
      expect(await why(failed(reason))).toContain(
        "read this as a test or an advert",
      );
  });
  it("reads the marker for no reply needed", async () => {
    expect(
      await why({ [eventKey("draft-none", LEAD, new Date(MADE))]: {} }),
    ).toContain("read this as a test or an advert");
  });
  it("finds the marker written just after midnight", async () => {
    expect(await why(failed("budget", "2027-01-02T00:00:05.000Z"))).toContain(
      "budget",
    );
  });
  it("says so when the board could not be reached", async () => {
    expect(
      await why({ [eventKey("pointer-failed", LEAD, new Date(MADE))]: {} }),
    ).toContain("Leads board could not be reached");
  });
  it("covers a broken rule, a timeout and a word it does not know", () => {
    expect(noDraftSentence("rule: dollar figure")).toContain("(dollar figure)");
    expect(noDraftSentence("timeout")).toContain("no answer in time");
    expect(noDraftSentence("other")).toContain("no answer in time");
  });
  it("explains a staff note that an older version stored", async () => {
    expect(
      await why({
        [draftKey(LEAD)]: {
          body: "I have not drafted a reply.",
          createdAt: "t",
          usedAt: null,
        },
      }),
    ).toContain("read this as a test or an advert");
  });
  it("says nothing for an open draft, a used one, or a lead with no marker", async () => {
    const draft = { body: "Hi Ana, thank you.", createdAt: "t", usedAt: null };
    expect(
      await why({ [draftKey(LEAD)]: draft, ...failed("budget") }),
    ).toBeNull();
    expect(
      await why({ [draftKey(LEAD)]: { ...draft, usedAt: "u" } }),
    ).toBeNull();
    expect(await why({})).toBeNull();
    expect(
      await noDraftWhyWith({ drafts: null, events: null }, LEAD, MADE),
    ).toBeNull();
    expect(
      await noDraftWhyWith(bucket(failed("budget")), LEAD, "bad"),
    ).toBeNull();
  });
});
