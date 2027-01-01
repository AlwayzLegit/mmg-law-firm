/**
 * Why an enquiry has no reply draft, in words for the staff (docs/lead-replies.md). Before this the
 * enquiry page showed nothing when a draft was not made, so nobody could tell "not yet" from "never".
 * The reason comes from the marker the drafting code leaves in the private bucket (lead-events.ts):
 * one word from a closed set, never text a visitor typed or the model wrote.
 */
import { NO_REPLY_NEEDED, STAFF_NOTE, isStaffNote } from "./draft-rules";
import {
  readStoredDraftWith,
  realDraftBucket,
  type DraftBucket,
} from "./drafts";
import {
  eventBucket,
  readLeadDraftFailureWith,
  type EventBucket,
} from "./lead-events";

const NOT_A_PERSON =
  "The assistant read this as a test or an advert, not a person asking for help, so it wrote no reply.";

/** The reason word as one sentence for the staff. */
export function noDraftSentence(reason: string): string {
  if (reason === NO_REPLY_NEEDED || reason === `rule: ${STAFF_NOTE}`)
    return NOT_A_PERSON;
  if (reason.startsWith("rule: "))
    return `The assistant's text broke a reply rule (${reason.slice(6)}), so it was not kept.`;
  if (reason === "budget")
    return "The day's budget for drafts was used up, so none was written.";
  if (reason === "pointer failed")
    return "The Leads board could not be reached, and the draft is only written after that.";
  return "The assistant gave no answer in time or had an error, so no draft was written.";
}

/**
 * The sentence for one lead, or null when it has an open draft, had one that was sent or dropped, or
 * left no marker (an older lead, a text, a lead added by hand). Never throws.
 */
export async function noDraftWhyWith(
  buckets: { drafts: DraftBucket | null; events: EventBucket | null },
  leadId: string,
  createdAt: string,
): Promise<string | null> {
  const stored = await readStoredDraftWith(buckets.drafts, leadId);
  if (stored)
    return stored.usedAt === null && isStaffNote(stored.body)
      ? NOT_A_PERSON
      : null;
  const reason = await readLeadDraftFailureWith(
    buckets.events,
    leadId,
    createdAt,
  );
  return reason ? noDraftSentence(reason) : null;
}

export async function noDraftWhy(
  leadId: string,
  createdAt: string,
): Promise<string | null> {
  return noDraftWhyWith(
    { drafts: await realDraftBucket(), events: eventBucket() },
    leadId,
    createdAt,
  );
}
