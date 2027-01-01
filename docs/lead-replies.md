# Automatic lead replies

Five features for new enquiries, each behind its own switch. Production has four on: sorting by
rules only (`LEAD_SORTING` = `rules`), the instant note, the inbox and the client sender. The
approval queue is off there, and sorting makes no model call. Staging has all five on, with a guard
that stops staging from writing to any real enquirer.

Code: `src/lib/leads/replies/`. Tables: `migrations/d1/0003_lead_replies.sql`. Mail Worker:
`cloudflare/mail-in/`.

## The switches

All are vars in `wrangler.jsonc`, per target. Production is the top level, staging is
`env.staging`. A var that is missing or empty means off. To turn one off again, remove its line
and deploy.

| Var | Value | What it turns on |
| --- | --- | --- |
| `LEAD_INSTANT_NOTE_SINCE` | an ISO time, for example `2026-12-26T00:00:00Z` | The instant note. The value is the switch-on time: an enquiry created before it never gets a note. `on` or a bare date is not accepted and leaves it off. |
| `LEAD_SORTING` | `on` or `rules` | Sorting of each new enquiry. `on`: rules, then the model. `rules`: rules only, no model call. |
| `LEAD_APPROVAL_QUEUE` | `on` | The Needs approval view, the approver alerts and reminders, and the owner and staff rule. Needs sorting on to have anything in it. |
| `LEAD_INBOX` | `on` | Per-enquiry Reply-To addresses, `/api/mail-in`, the Inbox view and unread counts. |
| `LEAD_CLIENT_SENDER` | `on` | Client-facing mail uses its own From name and address (Settings). System mail, sign-in links included, keeps `RESEND_FROM_EMAIL`. |

Two more names, which are not switches:

| Name | Kind | What it is |
| --- | --- | --- |
| `LEAD_TEST_RECIPIENTS` | var, staging only | The staging guard's list. Addresses or numbers, separated by commas. Staging has `delivered@resend.dev` (Resend's own test inbox). |
| `LEAD_INBOX_SECRET` | Worker secret | Signs the Reply-To addresses. Made on the deploy runner the first time `LEAD_INBOX` is on for a target (step "Lead inbox key"); nobody sees it and it is never replaced. Without it the Reply-To stays the intake address and inbound mail is held. |

With every switch off the site reads none of the new tables and behaves as before: same From,
same Reply-To, no new nav entries, no Settings card.

## The staging guard

On any host that is not `www.mmg-lawfirm.com` or `mmg-lawfirm.com`, an email or text to an
enquirer goes out only when the address or number is in `LEAD_TEST_RECIPIENTS`, compared whole.
No list means no one. It covers the instant note, the admin's Send, a reply draft, the approval
queue and the approver alert emails. A blocked send is logged on the thread as failed with a
plain message. The guard has no off position.

Proof: `src/lib/leads/replies/flags.test.ts`, `instant-note.test.ts` ("PROOF"),
`src/lib/leads/deliver-message.guard.test.ts` and `site.test.ts`.

## What each feature does

**Instant note.** One fixed English text (`instant-note.ts`), no model text. It says the message
arrived, that someone from the firm will be in touch, gives the firm phone, and says it is not
legal advice and creates no attorney-client relationship. The usual advertising and general
disclaimer footer is under it. One note per email address per 24 hours. None for spam, for an
enquiry with no email, or for one created before the switch-on time. Logged to `lead_messages`
(no author) and `audit_log` (`instant_note_sent`, `instant_note_failed`, `instant_note_skipped`).
It does not count as the first reply: the 15 and 60 minute call-back clock keeps running.

**Sorting.** Rules first (`sorting-rules.ts`), then the model through the `CREW_AI_DRAFTS` binding
(`sorting.ts`). The model gets the message with addresses and numbers scrubbed, and can only add
reasons. It can call spam only when the rules found nothing. The result and its reasons are kept
in `lead_triage` and shown on the enquiry page.

- Spam or test: status `spam`, audit entry `sorted_spam`, no note. To reverse it, set the status
  back on the enquiry page as for any other enquiry; sorting never touches it again.
  It sends no phone alert and is not in the dashboard's lead counts or daily chart. A real person
  filed there by mistake is still seen in four places: the email to the firm
  (`LEAD_NOTIFY_EMAIL`, production), the Leads board row, the weekday agenda email ("flagged as
  spam", last 24 hours) and the dashboard's Needs attention line (last 7 days). When sorting gives
  no answer within 15 seconds the phone alert goes as for any enquiry.
- Important: has an attorney, a deadline or filing date, an incident more than 18 months old, a
  death, a minor, a government body, a matter outside the practice areas, or not in English.
- Everything else: simple.

**Approval queue.** `/admin/leads/approvals` lists each important enquiry with the reasons, and
Approve and send, Edit, Drop. Only owner and staff accounts can press them; while an enquiry
waits, an intake account cannot send it anything from the enquiry page either. Approvers are
alerted by phone alert and by email to the list in Settings (empty by default), with reminders at
the 15 and 60 minute marks from the existing `sla-alerts` cron. The emails carry no name, contact
detail or text of the enquiry.

**Inbox.** Reply-To becomes `reply+<token>@inbox.mmg-lawfirm.com` (staging:
`inbox-staging.mmg-lawfirm.com`). The token is a random key plus an HMAC signature, not the
enquiry id. The mail Worker parses each message and hands it to the site. A message goes on the
enquiry's thread only when the token verifies, the From address is the enquirer's, and Cloudflare
reports `dmarc=pass`. Anything else goes to the holding list on `/admin/inbox`, where an owner or
staff member can attach it or dismiss it. Quoted text is cut. Attachments are not kept, only
counted. A new reply marks the enquiry unread and sends a phone alert.

**Sender.** Settings has the client-facing From name and address. Default: the firm's name and the
site config's intake address. The address must be on `mmg-lawfirm.com`.

## Delete personal data

The owner's "Delete personal data" on an enquiry also covers these tables
(`src/lib/leads/replies/privacy.ts`), for the enquiry and every duplicate merged into it, whether
or not a switch is on:

- Held mail: sender address, subject, body and message id are blanked, resolved rows included.
  A row still open is closed as dismissed, so it leaves the Inbox page. Held mail that named no
  enquiry but came from the person's own address is treated the same.
- Sorting: the reasons are emptied, on the enquiry and in its two sorting audit entries. A wait
  for approval ends as dropped.
- The 24 hour rule's hash of the address is deleted.
- The sender's Message-ID on inbound mail already on the thread is cleared.

It runs before the enquiry itself is blanked and in one database batch. If it fails, nothing has
been blanked and the owner can run it again.

A held message is attached to its thread in one database batch too: if the thread insert fails,
the message stays on the holding list.

## DNS records needed (not added yet)

None of these exist today. The zone's apex MX (Google Workspace), SPF and DMARC are not changed
by any of this.

For production, on `inbox.mmg-lawfirm.com`:

| Type | Name | Value |
| --- | --- | --- |
| MX | `inbox` | `route1.mx.cloudflare.net` |
| MX | `inbox` | `route2.mx.cloudflare.net` |
| MX | `inbox` | `route3.mx.cloudflare.net` |
| TXT | `inbox` | `v=spf1 include:_spf.mx.cloudflare.net ~all` |

For staging, the same four on `inbox-staging` instead of `inbox`.

These are the same records `inbox.jetnine.com` has in this account. Cloudflare writes them itself
when the subdomain is added under Email > Email Routing > Settings > Subdomains, with the MX
priorities it chooses; use that screen and keep what it adds. It may add a DKIM record for the
subdomain too; leave it.

Then, per subdomain, under Email Routing:

1. Routing rule: custom address `reply@inbox.mmg-lawfirm.com`, action "Send to a Worker",
   `mmg-law-mail-in` (staging: `reply@inbox-staging.mmg-lawfirm.com` to `mmg-law-mail-in-staging`).
2. Turn sub-addressing on, so `reply+<token>@` reaches the `reply@` rule. A subdomain cannot have
   a catch-all rule, which is why the address has this shape.

## Go-live steps

Staging first, each step in order. Production repeats them with the production names.

1. Merge the pull request. The staging deploy runs from main (`STAGING_ISOLATED` allows no other
   branch).
2. Apply `migrations/d1/0003_lead_replies.sql` to `mmg-law-staging` in the D1 console. It only
   adds tables and can be run twice. Until then every feature fails quiet and the selftest answers
   `migration 0003 not applied`.
3. Read the deploy log line `lead replies selftest: ok, N of N checks, cleaned yes`. To run it by
   hand: `POST https://staging.mmg-lawfirm.com/api/cron/lead-replies-selftest` with
   `Authorization: Bearer <CRON_SECRET>`.
4. Deploy the mail Worker: in `cloudflare/mail-in`, `npm install`, then
   `npx wrangler deploy --env staging`. It has no route and does nothing until a rule names it.
5. Add the staging subdomain, rule and sub-addressing as above.
6. Send a reply from a test mailbox to a Reply-To address taken from a staging test enquiry and
   see it on the thread. Send one from another mailbox and see it on the holding list.

For production, after the owner decides each switch:

1. Apply the migration to `mmg-law-production`.
2. Add the wanted vars to the top level of `wrangler.jsonc`. Set `LEAD_INSTANT_NOTE_SINCE` to the
   moment of the release, not earlier. Do not add `LEAD_TEST_RECIPIENTS`.
3. For the inbox: deploy `mmg-law-mail-in` (`npx wrangler deploy`), add the `inbox` subdomain,
   rule and sub-addressing.
4. For the sender: confirm the From address's domain is verified in Resend (`mmg-lawfirm.com` is,
   through the `resend._domainkey` record).
5. Add the approver addresses in Settings.

Way back for any feature: remove its var and deploy. The tables stay and are not read.

## Selftest

`POST /api/cron/lead-replies-selftest`. 404 unless `LEADS_REHEARSAL` is `1` (staging only), then
needs the cron token, and refuses the production host on top. It makes a few made-up enquiries,
checks the guard, the note and its 24 hour and switch-on rules, sorting, the approval roles, the
signed address, simulated inbound mail and the holding list, and the sender, then deletes what it
made. It sends one confirmation to the first test address. The answer is true or false per check.

## Not verified yet

- Nothing has run on staging: a branch cannot be deployed there. Everything above is proven by
  tests on the real schema over SQLite, not on D1.
- The mail Worker and the `MailIn` entry point have not been built or deployed. Inbound mail has
  only been simulated.
- Whether Email Routing can be turned on for this zone while the apex keeps Google's MX records.
  Subdomain routing is documented to work beside another provider at the apex, but it has not been
  tried on this zone.
- The exact `Authentication-Results` text Cloudflare adds on this zone. The sender check follows
  the documented format and holds anything it does not recognise.
- The model step of sorting against the live `CREW_AI_DRAFTS` binding.
