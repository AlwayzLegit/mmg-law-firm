# Deploy guide — MMG Law Firm

End-to-end walkthrough from a fresh clone to a live, lead-collecting site
on `mmg-lawfirm.com`. Read top to bottom the first time; subsequent deploys
are just `git push`.

---

## 0. Accounts you need

Sign up before you start — each one takes a minute and costs nothing
to provision (you'll upgrade to paid tiers when you go live).

- [Vercel](https://vercel.com/signup) — hosting. **Pro plan required for
  production** (Hobby ToS forbids commercial use).
- [Supabase](https://supabase.com/dashboard) — database, auth, storage.
  **Pro plan required for production** (free tier pauses projects after 7
  days idle and has no point-in-time recovery).
- [Resend](https://resend.com/signup) — transactional email for lead
  notifications.
- [Cloudflare](https://dash.cloudflare.com/sign-up) — Turnstile (bot
  protection) and, if you want, DNS for the domain.
- [GitHub](https://github.com/join) — push the repo here so Vercel can
  deploy it.

You also need:

- The `mmg-lawfirm.com` domain (or whichever domain you'll deploy to)
  with DNS access.
- A working email at the domain to receive lead notifications and to
  serve as the Resend `FROM` address.

---

## 1. Push the repo to GitHub

```bash
gh repo create mmg-lawfirm --private --source=. --push
# or, manually:
git remote add origin git@github.com:<you>/mmg-lawfirm.git
git push -u origin main
```

The `.env.local` file is gitignored — your secrets stay local.

---

## 2. Set up Supabase

### 2a. Create the project

1. [Supabase dashboard](https://supabase.com/dashboard) → **New project**.
2. Pick a region close to your users (US-West for California traffic).
3. Save the database password somewhere safe — you'll only see it once.
4. Wait ~2 minutes for provisioning.

### 2b. Apply the migrations

> **Schema freeze (audit MMG-M17).** Postgres schema changes are frozen until
> the cutover to D1. A change that cannot wait must also go into
> `migrations/d1/` and be named in `scripts/migrations/d1-ledger.json`; the CI
> step "Migration ledger" fails otherwise. Write down in the pull request where
> and when each file was run, since the SQL editor keeps no record.

Open **Project → SQL Editor** and run each file in `supabase/migrations/`
in order. Paste the contents of each file into a new query and click
**Run**.

| Order | File | What it does |
|---|---|---|
| 1 | `0001_init.sql` | Tables: counties, cities, practice_areas, location_pages, blog_posts, testimonials, case_results, leads, lead_notes, audit_log, admin_profiles. Indexes + `updated_at` triggers. |
| 2 | `0002_rls.sql` | Row-level security: public-read for published rows, admin-only otherwise. Defines the `is_admin()` helper. |
| 3 | `0003_seed_geo.sql` | Seeds California counties + Tier-1 cities. |
| 4 | `0004_attorney_profiles.sql` | Attorney bio table + Storage bucket `attorney-headshots`. Seeds Mihran's row (unpublished). |
| 5 | `0005_practice_areas_editor.sql` | Adds subtopics/what-to-do jsonb columns to `practice_areas`; seeds the 9 practice areas (unpublished). |
| 6 | `0006_legal_pages.sql` | `legal_pages` table + seeds 4 canonical rows (unpublished). |
| 7 | `0007_firm_settings.sql` | Singleton `firm_settings` row for founding year + sameAs URLs. |
| 8 | `0008_homepage_faqs.sql` | Adds `homepage_faqs_json` column to `firm_settings`. |
| 9 | `0009_security_hardening.sql` | Pins `set_updated_at()` search_path; locks down `attorney-headshots` listing; revokes `is_admin()` EXECUTE. |
| 10 | `0010_restore_is_admin_execute.sql` | Restores `is_admin()` EXECUTE for `anon`/`authenticated` (RLS policies need it). |
| 11 | `0011_firm_stats.sql` | Adds `years_practicing`, `settlements_total_display`, `cases_handled_display`, `consultations_display` to `firm_settings` (homepage "by the numbers" band). |
| 12 | `0012_rate_limits.sql` | Postgres-backed cross-instance rate limiter (`rate_limits` table + `bump_rate_limit()` RPC). Service-role-only writes. |
| 13–30 | `0013_…` → `0030_…` | Incremental features (trusted devices, follow-ups, redirects, media bucket, saved views, messages, tasks, content health, templates, lead merge/tags, redirects). Apply in order. |
| 31 | `0031_content_agent.sql` | Content-agent API: `api_keys` (scoped tokens), `agent_instructions`, `content_topics`, `agent_runs`, `agent_questions`, `api_idempotency`; blog review/keyword columns; `claim_content_topics()` RPC; service-role content-health function; seeds instructions v1. |
| 33 | `0033_private_auth_helpers.sql` | Moves `is_admin()` / `is_owner()` into the unexposed `app_private` schema. (There is no 0032 on `main`.) |
| 34 | `0034_drop_trusted_devices.sql` | Drops the device-trust table; admin login is email + password only. |
| 35 | `0035_admin_password_set.sql` | Adds `admin_profiles.password_set` (idempotent — a no-op where it was already added by hand). Required before `pnpm bootstrap-owner`. |
| 36 | `0036_lead_landing_url.sql` | Adds `leads.landing_url` (first-touch landing page; `source_url` stays the page the form was submitted from). |
| 37 | `0037_lead_intake_checklist.sql` | Adds `leads.intake` jsonb (intake checklist; `government_entity` switches the statute-of-limitations estimate to the 6-month claim). |
| 38 | `0038_lead_sla_alerted.sql` | Adds `leads.sla_alerted_at` + partial index so `/api/cron/sla-alerts` alerts each lead past the first-response target exactly once. |
| 39 | `0039_intake_read_only.sql` | Intake admins can read content and settings but not change them (editor-only write policies). |
| 40 | `0040_error_counts.sql` | Server error counts (OPS-21): `error_counts` table (RLS on, deny-all) plus `bump_error_count()` (service role only) and `error_counts_recent()` (two numbers, anon may read). `/api/health` shows `errors24h` and `errors3h` as `null` until this is applied. See `docs/error-count.md`. |

If you prefer the CLI:

```bash
pnpm dlx supabase login
pnpm dlx supabase link --project-ref <your-project-ref>
pnpm dlx supabase db push  # applies all migrations
```

### 2c. Confirm the storage bucket

**Project → Storage** — you should see `attorney-headshots` (public,
created by migration 0004). If it isn't there, re-run 0004 and check
SQL output for errors.

### 2d. Grab the keys

**Project → Settings → API** — copy:

| Vercel env var | Where to find it |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | "Project URL" |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | "Project API keys → anon public" |
| `SUPABASE_SERVICE_ROLE_KEY` | "Project API keys → service_role" — **secret, never expose to client** |

---

## 3. Create the first admin owner

There is no public sign-up and `/login` only accepts email + password, so
the first owner is created from your machine with the service-role key.
One command, idempotent, safe to re-run:

```bash
pnpm bootstrap-owner --email owner@mmg-lawfirm.com --name "Mihran Ghazaryan"
```

It reads `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and
`NEXT_PUBLIC_SITE_URL` from `.env.local` (or the environment), so point
those at the **production** project and the production site URL for a
live bootstrap. It creates the auth user (pre-confirmed), writes the
`admin_profiles` row as `owner`, and prints a one-time sign-in link.

Open the link in a browser: it signs you in and lands on `/onboarding`
to choose a password. From then on you sign in at `/login` with email +
password. The link works once and expires in an hour; re-run the script
for a fresh one.

No email is sent by this step on purpose — it works before Resend is
verified (§4). Once Resend is live, every later admin is invited from
`/admin/settings` and anyone locked out can self-serve with
“Forgot password?” on `/login`.

### How admin access works after that

| Situation | What to do |
|---|---|
| Add a colleague | Owner: `/admin/settings` → Invite. They get an email → “Set up your account” page → choose a password → `/admin`. Until then their row shows **Invite pending** with **Resend invite** / **Copy link**. |
| Invite email never arrived / link expired | Owner: **Resend invite**, or **Copy link** and send it by text. The invitee can also use “Forgot password?” on `/login`; it works before a password exists. |
| Forgot password | `/login` → “Forgot password?” → email → “Choose a new password” → sign in again. |
| Change your own password | `/admin/settings` → Security. |
| Revoke access | Owner: `/admin/settings` → Remove on their row (the last owner can't be removed). |

---

## 4. Set up Resend

### 4a. Verify your sending domain

[Resend → Domains → Add Domain](https://resend.com/domains) — enter
`mmg-lawfirm.com`. Resend will give you DNS records to add (SPF + DKIM,
plus optional DMARC). Add them in your DNS provider, then click **Verify
DNS Records** in Resend. Verification takes 5–60 minutes for DNS
propagation.

### 4b. Create an API key

[Resend → API Keys → Create API Key](https://resend.com/api-keys) —
"Sending access" only is fine.

| Vercel env var | Value |
|---|---|
| `RESEND_API_KEY` | The key from above |
| `RESEND_FROM_EMAIL` | An address on the verified domain (e.g. `intake@mmg-lawfirm.com`) |
| `LEAD_NOTIFY_EMAIL` | The inbox that receives "new lead" notifications (e.g. `mihran@mmg-lawfirm.com`) |

If `RESEND_FROM_EMAIL` isn't on a verified domain, every send returns
422 and the lead form will look like it's working but no email lands.

---

## 5. Set up Cloudflare Turnstile

[Turnstile → Add Site](https://dash.cloudflare.com/?to=/:account/turnstile)
— give it a name like "MMG Law", widget mode **Managed**.

Hostnames to add:
- `mmg-lawfirm.com`
- `www.mmg-lawfirm.com`
- `localhost` (so your local dev sessions work too)
- Your Vercel preview URL pattern, e.g. `*.vercel.app`, if you use
  preview deploys

| Vercel env var | Value |
|---|---|
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | "Site Key" — public |
| `TURNSTILE_SECRET_KEY` | "Secret Key" — server-only |

Without these, the lead form will fail every submission server-side.

---

## 6. Deploy to Vercel

> **Since 2026-10-25 production is served by Cloudflare**, not Vercel:
> `www.mmg-lawfirm.com` and the apex are custom domains of the
> `mmg-law-firm` Worker (`routes` in `wrangler.jsonc`). Every merge to
> `main` that changes a file the Worker build reads starts the "Cloudflare deploy"
> workflow: it deploys staging and reads the staging site from outside. Since
> OPS-729 a push no longer reaches production: the "Cloudflare release"
> workflow does that once a day at 15:05 UTC (7:05 AM Pacific standard time,
> 8:05 PM in Pakistan), and waits for your one approval click in the Actions tab
> (see "Daily production release (OPS-729)"). The Worker runs the scheduled jobs (`vercel.json` crons
> are empty). Vercel still builds every push but serves no traffic; it is
> kept, env vars untouched, as the rollback until 2026-11-24
> (`docs/cloudflare-migration-plan.md` §E). Production env vars therefore
> change in the GitHub environment `cloudflare-production`, then a
> production deploy. The rest of this section is the original Vercel setup.

### 6a. Import the GitHub repo

[Vercel → Add New → Project](https://vercel.com/new) → import the
`mmg-lawfirm` repo. Vercel auto-detects Next.js. Default build
settings (framework preset: Next.js, build command: `pnpm build`,
output directory: `.next`) are correct — don't override.

### 6b. Set env vars

In **Settings → Environment Variables**, add every variable from
`.env.local.example`. Apply each to **Production**, **Preview**, and
**Development** unless you have a reason to scope down.

| Variable | Required for prod? | Notes |
|---|---|---|
| `NEXT_PUBLIC_SITE_URL` | Yes | Set to `https://www.mmg-lawfirm.com` (no trailing slash). **⚠️ Critical for SEO**: every canonical tag, `og:url`, JSON-LD `url`, sitemap `<loc>`, and robots `Host:` is derived from this. If it points to the wrong hostname (e.g. a branch preview alias like `mmg-law-firm-git-main-….vercel.app`), Google treats that hostname as canonical and ignores your real domain. Update + redeploy any time the canonical URL changes. |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | From step 2d |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes | From step 2d |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | From step 2d — secret |
| `RESEND_API_KEY` | Yes | From step 4b |
| `RESEND_FROM_EMAIL` | Yes | From step 4b |
| `LEAD_NOTIFY_EMAIL` | Yes | From step 4b |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Yes | From step 5 |
| `TURNSTILE_SECRET_KEY` | Yes | From step 5 |
| `REVALIDATE_SECRET` | Yes | Any random string — `openssl rand -hex 32` |
| `CRON_SECRET` | Yes | Any random string — `openssl rand -hex 32`. Without it the five scheduled jobs (`src/lib/cron/schedules.ts`) return 503. Production only; the scheduler sends it as `Authorization: Bearer`. |
| `NEXT_PUBLIC_LOCALE_PAGES_LIVE` | No | `1` publishes the Armenian, Russian and Spanish pages (`/hy`, `/ru`, `/es` and their `/contact` pages): indexable, hreflang on the English home/contact pages, sitemap entries, language links in the footer and mobile menu. Unset (default) the pages still render but `noindex`, for attorney review of the translations (`src/lib/i18n/dictionaries/{hy,ru,es}.ts`). Build-time variable: redeploy after changing it. **Set to `1` since 2026-10-25** (owner decision, before attorney review) as a GitHub repository variable, which the Cloudflare builds read, and on Vercel production. |
| `TWILIO_*` | No | Leave blank until 10DLC is registered |
| `NEXT_PUBLIC_GA_ID` | No | Add when GA4 is set up |

`src/lib/env.ts` will throw at runtime in production if any required
var is empty — the deploy will fail healthily rather than silently
operate broken.

### 6c. Connect the domain

**Settings → Domains** → add `mmg-lawfirm.com` and `www.mmg-lawfirm.com`.
Vercel shows the DNS records to add at your DNS provider. SSL is
automatic via Let's Encrypt once DNS resolves.

> If your DNS is on Cloudflare, set the records to **DNS only**
> (grey-cloud), not proxied. Vercel handles the certificate; double-proxying
> breaks it.

### 6d. Deploy

Push to `main` triggers a deploy automatically. Watch the build log —
the first deploy takes ~2 minutes. The build will run `pnpm build`,
generating ~73 pages (homepage + practice areas + location pages +
attorney bio + legal pages + admin shell).

---

### 6e. Cloudflare staging and production

The site also builds as a Cloudflare Worker (`pnpm cf:build`, deployed by
the "Cloudflare deploy (staging)" GitHub Actions workflow). The account
side and the exact order of steps are in `docs/cloudflare-migration-plan.md`
§C. Repo secrets come from your local `.env.local` via
`pnpm github-secrets` (uses `gh secret set`; nothing is printed). Any host
other than `NEXT_PUBLIC_SITE_URL` gets `X-Robots-Tag: noindex` from
`src/proxy.ts`, so staging and the workers.dev URL never compete with
production in search.

**Where the secrets live.** In the GitHub environments `cloudflare-production`
and `cloudflare-staging`, which the "Cloudflare deploy" workflow reads for the
build and forwards to the matching Worker (staging's build drops the
analytics keys). They were moved there from Vercel once, in October 2026, by a
script that ran inside a Vercel production build. That script, its build step
and its test were removed (audit MMG-M15): `pnpm build` is `next build` again,
and no build can write GitHub secrets.

## 7. Smoke test the live site

Walk through this checklist on the deployed URL:

- [ ] Homepage loads, hero + practice-areas grid render, no console errors
- [ ] `/practice-areas/car-accidents` renders with FAQs at the bottom
- [ ] `/locations/los-angeles-county/glendale` renders
- [ ] `/legal/privacy`, `/legal/disclaimer`, `/legal/ccpa`,
      `/legal/accessibility` all render
- [ ] `/attorneys/mihran-ghazaryan` renders the bio
- [ ] Footer shows "Established 2018" and the firm address
- [ ] `/contact` lead form: submit a test entry → check Supabase
      `leads` table for the row, check the LEAD_NOTIFY_EMAIL inbox for
      the notification
- [ ] `/login` → sign in with the owner email + password → land in `/admin`
- [ ] `/login` → “Forgot password?” → email arrives → opens `/reset-password`
- [ ] [Google Rich Results Test](https://search.google.com/test/rich-results)
      against the homepage — should detect LegalService + WebSite + Person

---

## 8. Populate real content

Open `/admin/content/pages` and walk through each editor:

| Editor | What to enter |
|---|---|
| `/admin/content/attorneys/<id>` | Real bio, headshot upload, education, bar admission date, federal-court admissions, sameAs URLs (Avvo/Justia/LinkedIn) |
| `/admin/content/practice-areas/<id>` | For each of the 9 areas: refine the in-code fallback body, finalize subtopics + what-to-do + FAQs, click **Publish** |
| `/admin/content/legal/<id>` | For each of 4 pages: refine, set effective date, click **Mark reviewed**, then **Publish** |
| `/admin/settings/firm` | Confirm founding year + sameAs URLs, refine homepage FAQs |
| `/admin/content/blog` | Optional — start writing |
| `/admin/content/testimonials` | Add real client testimonials with consent |
| `/admin/case-results` | Add real anonymized case results |
| `/admin/content/counties/<id>`, `/admin/content/cities/<id>` | Refine intro_md and local stats per location you want to publish |
| `/admin/content/location-pages` | For each city × practice area combo, fill in the unique `local_angle_md` (required to publish — empty pages stay hidden by RLS) |

Every editor pre-fills with the in-code fallback so you're refining
existing copy, not starting from blank.

---

## 9. After launch

- **Inbox triage**: leads flow into `/admin/leads`. Use the kanban view
  to move them through the pipeline (`new → contacted → qualified →
  signed | rejected`).
- **Spam handling**: lead form runs Cloudflare Turnstile + IP rate
  limiting (5 / hour) + heuristics. Suspect leads land with
  `status='spam'` and don't trigger notifications. Review the spam queue
  weekly.
- **Content review**: `/admin/content/legal` warns if any legal page
  hasn't been reviewed in 12 months (per spec §10.4). Click **Mark
  reviewed now** on each page annually.
- **Sitemap**: `/sitemap.xml` is generated dynamically from published
  rows. Submit it to Google Search Console once and it stays current.
- **Analytics**: when you add `NEXT_PUBLIC_GA_ID`, GA4 starts firing
  automatically. No additional config needed.

---

## 10. When you're ready for SMS

Once the firm completes 10DLC brand + campaign registration with a
carrier (typically through Twilio's regulatory portal or a third-party
aggregator), set the three `TWILIO_*` env vars in Vercel and redeploy.
The lead pipeline will start sending SMS notifications to the firm
phone in addition to email. Until then, leave them blank — the SMS
sender is stubbed and no-ops.

---

## 11. Common gotchas

- **"Edge runtime not supported"** — `src/proxy.ts` uses Node runtime by
  design (Supabase SSR doesn't work on edge). Don't add
  `export const runtime = "edge"` anywhere.
- **Sign-in link opens but lands on /login?error=not-admin** — the auth
  user exists, but `admin_profiles` has no matching row (or the
  `password_set` column is missing — apply migration 0035). Re-run
  `pnpm bootstrap-owner` for the owner, or invite the person from
  `/admin/settings`.
- **“Invalid email or password” for a new admin** — they never chose a
  password (invite link unused or expired). Resend the invite from
  `/admin/settings`, or they can use “Forgot password?” on `/login`.
- **Lead form submits but no email arrives** — usually `RESEND_FROM_EMAIL`
  is on an unverified domain. Check Resend → Logs for the 422.
- **Static pages show stale content after editing in admin** — the
  server actions revalidate the touched paths, but Vercel's CDN can
  hold the old version for ~30 seconds. Hard-refresh once and it
  catches up.
- **JSON-LD missing** — sitewide LegalService graph emits via
  `<SchemaGraph />` in `src/app/layout.tsx`. Per-page schemas (article,
  FAQ, breadcrumb) emit from the page components. Validate with the
  Rich Results Test.
- **`/admin` 404 for everyone** — `proxy.ts` redirects `/admin/*` to
  `/login` when Supabase env vars are unset. If they're set but you
  still get redirected after login, see §3.

## Health monitor (OPS-18)

`.github/workflows/health-monitor.yml` probes production from outside every
15 minutes (cron `7,22,37,52 * * * *`) with `scripts/health/probe.mjs`.
Read-only: it only sends GET, it never submits the lead form and never
requests `/api/leads`, and it holds no secret.

What it checks: the home page, the lead form on `/contact` twice (the stored
page copy, then `/contact?_rsc=health`, which skips the page store and is
rendered fresh by the app Worker, so a broken app Worker behind healthy stored
pages is caught), one `/_next/static/` script file named by the contact page
(a page from an older build can point at files the next deploy removed, and
then the form never hydrates), and `/practice-areas/car-accidents`. It tries
twice, 30 seconds apart, before it fails.

A red scheduled run is an Incident, and P1 when a contact check fails. If the
form check passes on the stored page but fails on `?_rsc=health`, the app
Worker is down behind healthy stored pages: that is the case this exists for.
If every check answers 403, Cloudflare is challenging the GitHub runner: that
needs a firewall rule from the owner, not a looser probe.

Cost: the repo is public, so GitHub bills 0 minutes for standard runners, at
about 2,900 runs a month. If the repo is ever made private this cadence would
cost about 2,900 minutes a month: slow the cron down first. To silence the
monitor at once: GitHub, Actions, Health monitor, Disable workflow.

A change to the workflow or the probe under `.github/` or `scripts/` starts no
"Cloudflare deploy" run: those paths are on the deploy skip list (see
"What starts a production deploy" below).

## Monitor (OPS-59)

A small Worker, `mmg-law-firm-monitor`, checks the site from Cloudflare every 15
minutes and serves its result at `GET /status`, so the check costs no GitHub
workflow minutes once the repo is private, and it keeps answering when the site
does not. It is not part of the site's two Workers and shares nothing with them.

- **What it checks.** The same list as the GitHub probe: `scripts/health/checks.mjs`
  (home page, the lead form twice, the verification fallback, one page script, a
  practice page and `/api/health`). GET only. A failed round is tried again after
  30 seconds before it counts.
- **Status address.** `https://mmg-law-firm-monitor.<account>.workers.dev/status`
  (the deploy run prints it). Fixed fields only: `v`, `ok`, `checkedAt`,
  `firstRoundAt`, `quietUntil`, `failingSince`, `streak`, `lines`, `lastFailure`,
  `alerts`, `wouldHaveRaised`, `incidents`. It answers 503 when no round is stored
  or the last one is over 45 minutes old (the monitor itself stopped) and 404 for
  everything else. Read it from GitHub: Actions, "Health monitor", Run workflow,
  job `monitor-status`.
- **Quiet start.** A new alarm records what it would have raised and raises
  nothing. The monitor is quiet for `QUIET_HOURS` (24, in
  `scripts/health/monitor/wrangler.jsonc`) after its first stored round: failures
  in that time go to `wouldHaveRaised` and open no incident.
- **Email is the owner's switch.** Without it `/status` says
  `"alerts":"not configured"` and nothing is emailed. To turn it on: GitHub,
  Settings, Secrets and variables, Actions, Variables, New repository variable
  `MONITOR_ALERT_EMAIL` with the address to tell, then Actions, "Monitor deploy",
  Run workflow. The workflow gives the monitor that address and the mail key the
  repo already holds (`RESEND_API_KEY`, `RESEND_FROM_EMAIL`). One email when an
  incident starts, one an hour while it lasts, one when it ends. Take it back:
  delete the variable and run "Monitor deploy" again with no variable, then delete
  the three settings on the Worker in the Cloudflare dashboard.
- **Deploy.** `.github/workflows/monitor-deploy.yml`, on a push to `main` that
  changes `scripts/health/`, and by hand. It uses the environment
  `cloudflare-production`, so it waits for the same approval click. It has no pull
  request trigger: the job holds the Cloudflare token. The pull request rehearsal
  is the `self-test` job of "Health monitor": one real round of the Worker under
  `wrangler dev`, with no account and no secret.
- **Rehearsal (OPS-397).** "Monitor deploy" with `rehearse` true deploys a throwaway
  copy, `mmg-law-firm-monitor-rehearsal`, and starts its one round itself with
  `POST /rehearse` (OPS-397: a fresh Worker's first cron never fired in 17 minutes).
  The request carries a per-run random value in the header `x-rehearsal-nonce`; the
  copy runs the round only when the copy is a rehearsal (`REHEARSAL=1`) and the header
  equals the value the workflow gave it. The real monitor has no `REHEARSAL_NONCE`, so
  `/rehearse` there is a 404 like any other address. Read the run log for
  `rehearsal: round started: 200`, the `rehearsal: poll` lines and
  `rehearsal: row filed: yes`; the Inbox shows one row ending `[rehearsal]`.
- **Silence it.** Remove the `crons` line in `scripts/health/monitor/wrangler.jsonc`
  and run "Monitor deploy", or disable the trigger on the Worker in the Cloudflare
  dashboard. Deleting the Worker is done in the dashboard.
- The 15 minute GitHub check stays until the monitor's quiet record has been read
  (OPS-68 then removes it). Neither workflow starts a deploy of the site.

## What starts a production deploy (OPS-33)

A push to `main` starts the "Cloudflare deploy" workflow, unless every changed
file is on the skip list. The run deploys staging and checks it. Production is
not part of a push since OPS-729: it ships once a day, after your approval (see
"Daily production release (OPS-729)" below). The list is the `paths:` block between the two `deploy-skip` comments in
`.github/workflows/cloudflare-deploy.yml`. It skips prose and things that run
outside the Worker: `docs/`, `*.md` outside `src/` and `public/`, `.github/`
(except the deploy workflow itself), `scripts/`, `tools/`, `supabase/`, tests
under `src/`, and `vitest.config.ts`. Everything else deploys, including
`src/**` (even `.md` files there), `public/**`, `cloudflare/`, `package.json`,
the lockfile and the Worker configs.

- The list is proven, not trusted. The pull request check "Deploy skip check"
  (`scripts/deploy-skip/check.mjs`) fails when a file the build reads could be
  skipped, when shipped code imports a skipped file or names a skipped folder,
  or when a shipped folder holds a dot-named file (GitHub's docs do not say how
  a path filter treats those). Its summary says whether merging that pull
  request will start a production deploy.
- To skip a new path, add it to the block with a comment saying why it is safe,
  and make the check pass. Do not add a path the check cannot prove.
- `.github/workflows/cloudflare-deploy-target.yml` (the workflow that does the
  work of one target) is a build input like the deploy workflow itself, so a
  change to it deploys. The check reads its `run:` lines too; the one line it
  allows to name a path under `scripts/` is the probe in its `check` job, which
  runs after the deploy and which the build never reads.
- A push touching more than 3,000 files may be judged wrongly by GitHub: check
  the Actions tab after such a merge.
- To ship by hand at any time (the urgent path): Actions, "Cloudflare deploy", Run
  workflow, target production. A change that was skipped by mistake ships with that
  run, after your approval. The approval on the `cloudflare-production` environment is
  your setting and this list never touches it.

## The staging gate (OPS-58)

A deploy is a line of stages, and a failed stage stops it. A push to `main` runs
stages 1 and 2 only; the daily release (OPS-729) and the rehearsal run all four:

1. `staging / deploy`: build and ship the staging Worker
   (`mmg-law-firm-staging` behind `mmg-law-firm-front-staging`, on
   `https://staging.mmg-lawfirm.com`). No scheduled jobs run there. Staging
   reads its own D1 database since OPS-467 (see "Staging on D1"); before that it
   shared the production database.
2. `staging / check`: `node scripts/health/probe.mjs --with-health` reads the
   staging site from outside (home page, the lead form twice, one page script,
   a practice page, `/api/health`). Read-only, no secret.
3. `production / deploy`: starts only when step 2 is green (`needs: staging`,
   no `always()` anywhere on the path). It waits for the owner's click on
   the `cloudflare-production` environment until the owner removes that click.
   In "Cloudflare deploy" only the rehearsal reaches this job; the daily release
   has its own copy of the line.
4. `production / check`: the same probe against `https://www.mmg-lawfirm.com`.
   A red run here means the site is up on the new build but unhealthy: read
   `/api/health` and the Worker logs, then fix forward or ship by hand.

The gate proves the commit, not the bundle: staging and production are two
builds of the same commit, because `NEXT_PUBLIC_SITE_URL` and the analytics keys
are inlined at build time.

The three targets by hand (Actions, "Cloudflare deploy", Run workflow):

- `staging`: staging only, then its check. Cannot touch production.
- `production`: production alone, not gated. This is the way back when staging
  itself is broken. `cron_enabled` stays on unless you mean to pause the jobs.
- `rehearse-gate`: a test of the gate. Staging deploys, its check is pointed at a
  path that does not exist and must fail, and `production` must end the run as
  skipped. If `production` ever shows as waiting, queued or running in a
  rehearsal, cancel the run: the gate is wrong. The guard in the called workflow
  also refuses a rehearsal that reaches production.

Cost: about 10 billed minutes for every merge that touches the app (staging 9,
check 1) and about 18 for each daily release that ships (staging, check,
production, check), once the repo is private. Public repos bill 0.

Way back: revert the merge commit. While the owner's click exists that restores
the old single job. Once the click is gone, fix forward or ship by hand with
target `production`, because a revert would deploy unchecked.

## Daily production release (OPS-729)

Before OPS-729 every merge to `main` queued a production deploy that waited for
the owner's click, and the next merge's run could not even start its staging
part until that click was made. Now a push deploys staging and checks it and
stops there. Production ships once a day from `main`'s head, behind one click.

- **What starts it.** `.github/workflows/cloudflare-release.yml`, "Cloudflare
  release", on a schedule at `5 15 * * *` UTC: 7:05 AM Pacific standard time,
  8:05 AM daylight time, 8:05 PM in Pakistan all year. GitHub may start a
  scheduled run a few minutes late. A schedule runs only on `main`.
- **The list.** Its `list` job runs `scripts/deploy/release-list.mjs` and prints
  one line, then one line per commit:
  `release: 3 commits since 1214b73 to cdacda7, deploys yes: OPS-693, OPS-728`.
  "Since" is the newest successful deployment made by Cloudflare release
  (`production / deploy`) or Cloudflare deploy by hand (`production-by-hand /
  deploy`) on the GitHub environment `cloudflare-production`. A newer one that
  still waits for a click, or failed, is passed over, and so is a success of
  Monitor deploy, Staging copy or the front-only job: they use the same
  environment but ship no app, and each is printed as `passed over:` with its run
  and job (OPS-784). A `live:` line names the run and job that was counted. The
  same text is in the run's summary. That list is what the click ships.
- **A day with nothing to ship.** When the commits since then change only files on
  the skip list (docs, scripts, tests, workflows), or there are none, `deploys no`
  is printed and no deploy job runs: nothing waits for a click.
- **Staging, then one click.** When it deploys, staging is deployed again from the
  same commit and checked, then `production / deploy` waits on the environment
  `cloudflare-production`. Your click on that run is the one click of the day;
  `production / check` follows it. Nothing here removes the click.
- **Older waiting runs are cancelled.** The `list` job cancels older runs of
  "Cloudflare release" and older push runs of "Cloudflare deploy" that still wait
  for a click, and prints `cancelled waiting run [id]` for each, so one click always
  ships the newest list. A run you started by hand is never cancelled.
- **The urgent path.** A fix for something that loses leads or bookings ships alone,
  at once: Actions, "Cloudflare deploy", Run workflow, target `production`, then the
  click. It is also the way back.
- **By hand.** "Cloudflare release", Run workflow, with `dry_run` on (the default)
  prints the list and does nothing else: no cancel, no deploy. With `dry_run`
  unchecked, from `main`, it runs the whole release now.
- **Proof.** The list is tested with fixtures only
  (`node --test scripts/deploy/release-list.test.mjs`). The first live read is a dry run on
  `main` right after the merge; the first scheduled run is the second.
- **Way back.** Revert the merge commit: a push deploys production again behind the
  click, and `cloudflare-release.yml` is gone.
- **Not covered.** "Monitor deploy" (`monitor-deploy.yml`) is a different workflow
  and still waits for its own click when `scripts/health/` changes. Its deployment
  is passed over by the list, so it never becomes the "since" commit (OPS-784).

## D1 data layer (OPS-353 part 1)

Part 1 of moving the database from Supabase to Cloudflare D1 (OPS-353, owner
approved 2026-11-27). It adds the D1 schema and a drop-in query client and
changes nothing that runs: `DATA_PROVIDER` is unset everywhere, no wrangler
config names a D1 database, and production and staging still read and write
Supabase.

**What is in the repo**

- `migrations/d1/0001_schema.sql`: the 27 tables as they stand after Supabase
  migration 0040, with the indexes and the `updated_at` and `blog_posts.review_status`
  triggers. Same table and column names as Supabase, so rows can be copied 1:1
  later. Types: ids TEXT (UUID), timestamps ISO-8601 UTC TEXT, booleans INTEGER
  0/1, jsonb and arrays JSON TEXT.
- `src/lib/db/d1Client.ts`, `d1Sql.ts`: a PostgREST-compatible query client over
  a D1 binding, ported from The Look (commit a6db2f6). Same call shapes as
  supabase-js (`from().select().eq()...`, results `{ data, error, count, status }`,
  never rejects). Adds what MMG Law's queries use and The Look's did not: nested
  and `!inner` embeds, filters on embedded columns (`cities.counties.slug`),
  `.contains("tags", [...])`.
- `src/lib/db/d1Schema.generated.ts`: generated from the SQL by
  `pnpm d1:schema`; a test fails while it is stale.
- `src/lib/db/provider.ts`: the switch. `DATA_PROVIDER=d1` (exactly that value)
  sends `.from()` and `.rpc()` to the binding named `DB`; `.auth` and
  `.storage` still go to Supabase. Anything else leaves the Supabase client
  untouched. Wired into `getServiceSupabase`, `getServerSupabase` and
  `getStaticSupabase`.
- `scripts/cloudflare/pg-tables.mjs` and `src/lib/db/d1Schema.test.ts`: the test
  that fails when a table or column in `supabase/migrations` has no D1 twin, so
  a new Supabase migration cannot ship without its D1 change.
- CI job "D1 data layer": applies the schema to wrangler's local D1 (workerd)
  with `cloudflare/wrangler.d1-ci.jsonc` and runs `src/lib/db/d1Smoke.test.ts`,
  which prints `d1 smoke: N of 7`. No secret.

**What D1 mode does not have yet (part 2 and later), so nobody sets it first**

- (Done, OPS-404: D1 mode now enforces the policy map, see "Row-level security
  in D1 mode" below.) The Postgres functions run in code since part 2a
  (OPS-364): see below. `rpc()` still answers `PGRST202` for `is_admin`,
  `is_owner` and `is_editor`: they are the role checks of the policy map.
- The seed rows and the data copy, sign-in (Supabase Auth), file storage (R2),
  and the D1 database and its binding in `wrangler.jsonc`.

Differences to know when reading D1 results: `word_count` counts spaces, so
double spaces over-count by one (Postgres counts words); `agent_instructions.version`
has no sequence, the caller supplies it; `order()` and filters on a column of an
embedded table are not supported except the `!inner` filters above.

To run it locally: `pnpm exec wrangler d1 execute DB --local --persist-to .wrangler/state --config cloudflare/wrangler.d1-ci.jsonc --file migrations/d1/0001_schema.sql`, then
`D1_SMOKE=1 pnpm exec vitest run src/lib/db`.

## Front only and held enquiries (OPS-398)

**When to use it.** The app cannot be built or deployed (for example the database is down, so `pnpm cf:build` times out on the pages it prerenders), but enquiries must still be taken. The workflow `Cloudflare deploy` has two extra choices of `target`:

- `front-staging`: deploys only `mmg-law-firm-front-staging`.
- `front-production`: deploys only `mmg-law-firm-front`. It runs only on `main` (a branch can never put its front Worker on www), and its environment still waits for the owner's approval click.

Neither builds or deploys the app, sets secrets or pre-loads pages. The build id is read from the live site (`x-build-id` of `/contact`) and passed to the front Worker, so every stored page stays valid: a new build id would drop them all, and each page would then render against the database. The log prints `front only: BUILD_ID <id> (read from live)`. The probe after it skips `/api/health`, which fails for the database.

**Who starts it.** Claude in chat, or the Merge captain on staging. Production only after the owner's yes, with his click.

**What is held.** The front Worker (`src/lib/cloudflare/lead-hold.ts`) sits in front of `POST /api/leads`. When the app answers 500 `db-insert-failed`, or does not answer within 15 seconds, the enquiry is written to the private cache bucket under `held-leads/<date>/<id>.json` and the visitor sees the normal thank-you only after that write succeeded. Held: the lead fields the form posted (never the Turnstile token) and a consent record (time received, IP, user agent). Not held: anything else. A copy held on a timeout is deleted again when the app then answers with a 4xx or with a stored lead. While the database is down a real enquiry takes the app-timeout path (the rate limit waits on the database before anything else), so held records carry reason `app-timeout`, not `db-insert-failed`, and have not been checked by Turnstile: the replay (OPS-399, below) validates them without Turnstile and tags them `captcha-unchecked`.

**Privacy.** While the database is down a held enquiry sits in an R2 object outside the database, readable by anyone with R2 access on the Cloudflare account. The 7 day lifecycle rule `expire-held-leads` (added by the step `Held enquiries expire`) deletes it. Nothing is logged except fixed words. Replay of held enquiries into `leads` is OPS-399 (see Replay below) and must be live within 7 days of the first hold.

**Reading the count.** `GET /api/health` shows `heldLeads` (OPS-399). Claude in chat can also list the objects under `held-leads/` by prefix (a count, never the content).

**Proof.** The step `Smoke lead hold` runs the staging self test first (the var `HOLD_SELFTEST` and the header `x-hold-selftest`, honoured on the exact staging host only): it holds a made-up enquiry without calling the app, reads it back, checks the token is absent and deletes it: `hold selftest: held yes, read back yes, token absent yes`, `hold selftest: deleted`. It then prints `pass-through: 400 invalid-json` on every target. The app reads the rate limit from the database before it reads the body, so while the database does not answer it cannot send that 400; only then, and only when `/api/health` names the database as failing, the step prints `pass-through: not proved, the app did not answer in 20 s and /api/health names the database as failing` instead of failing. Read that line as an open item, not a pass: run the step again once a database answers.

**Way back.** Revert the pull request and run `front-production` on `main` again (it redeploys the earlier front Worker with the live build id), or roll `mmg-law-firm-front` back to its previous version in Cloudflare.

### Replay (OPS-399)

`src/lib/leads/replay-held.ts` puts held enquiries into `leads`. A cron runs it every 15 minutes at :07, :22, :37 and :52 (`/api/cron/replay-held-leads`, behind `CRON_SECRET`, production only like every cron; never started by a visitor). Each round reads at most 25 objects under `held-leads/` (never `held-leads/selftest/`), oldest first.

- **Insert.** The same slug lookups, spam check and columns as `/api/leads`, except `consent_ts` is the time the enquiry was received, `consent_ip` and `user_agent` come from the held consent record, and `consent_contact` is what the person ticked. Tags: the language tag, `held-replay`, and `captcha-unchecked` when the reason is `app-timeout` (Turnstile could not be checked then, and a token cannot be checked later: it is single use and lives 300 seconds). A sixth enquiry from one address inside an hour is stored as spam, as the route's limit of 5 an hour would have done. Notification: the usual email and text, subject `New lead (held, received <time>): <name>`, and an `audit_log` row `create_replayed`. Spam is stored without notifying.
- **Idempotent.** A lead with the same phone and a `consent_ts` from one minute before to five minutes after the received time counts as a duplicate (this also catches an enquiry the app stored late). A duplicate inserts nothing and its object is deleted.
- **Delete.** An object is deleted only after its insert returned an id. Also deleted: an invalid record (fails the lead schema) and the owner-approved test enquiry whose name starts `TEST Crew`, which is never stored. A failing insert, or a lookup that fails, stops the round and keeps every object for the next one.
- **Count.** `GET /api/health` shows `heldLeads`, the number of objects waiting (selftest objects left out; `null` when it cannot be counted). It never changes `ok` or the status code. It should be 0 about 20 minutes after a deploy once the database answers. `heldLeadsStale` (MMG-L1) counts the ones held more than 2 hours ago; the health monitor fails its run when it is above 0 (quiet, a warning only, until 2026-12-15), because the replay should have taken them and the 7 day rule is coming.
- **Deadline.** A held object expires 7 days after it was held (lifecycle rule `expire-held-leads`). A replay that has not run by then loses the enquiry.
- **Logs.** One fixed line of counts, `[replay-held] mode=live listed=… inserted=… duplicate=… invalid=… test=… spam=… kept=…`. Never a lead field, an address or an object key.
- **Proof.** The step `Smoke held replay` prints, on staging, `replay selftest: listed 2, valid 1, invalid 1, would insert 1` and `replay selftest: deleted` (two made-up objects under `held-leads/selftest/replay/`, checked, nothing inserted); on production `replay dry: listed N, valid N, duplicate N, invalid N, test N` (a dry round, nothing inserted or deleted). While the database is down and `/api/health` names it as failing it prints `replay: not proved, /api/health names the database as failing`: read that as an open item, not a pass.
- **Way back.** Revert the pull request and deploy `main`, and remove the expression `7,22,37,52 * * * *` with it. The replay deletes an object only after its lead is stored, so a revert loses nothing; a replayed lead stays in `leads` with the tag `held-replay`.

## Background page refreshes are capped (OPS-394)

A crawler (the daily Semrush Site Audit) can find thousands of stale pages at once, and each one queues a background refresh that reads the database. `wrangler.jsonc` (production and staging) sets three vars that cap that queue: `MAX_REVALIDATE_CONCURRENCY` 2 (queue shards, OpenNext default 10), `NEXT_CACHE_DO_QUEUE_MAX_REVALIDATION` 2 (refreshes at once per shard, default 5) and `NEXT_CACHE_DO_QUEUE_MAX_RETRIES` 2 (default 6). That is at most 4 refreshes at once instead of 50. No page's `revalidate` time changed. A test in `src/lib/cron/schedules.test.ts` keeps both environments equal. If a stale page refreshes too slowly, raise the numbers; reverting the change puts back OpenNext's defaults.

## A stuck tag cache shard no longer holds a page render (OPS-755)

On 2026-12-21 the lead form page took over 15 s to render because one `DOShardedTagCache` shard stopped answering for about a minute (Workers Logs, OPS-758). OpenNext awaits every shard a page's tags fall in with no timeout, so a call that never answers held the page. `open-next.config.ts` now wraps the three read methods (`getLastRevalidated`, `hasBeenRevalidated`, `isStale`) with `withReadDeadline` (`src/lib/cloudflare/tag-cache-deadline.ts`): a read that has not answered after 2 s gets the answer OpenNext gives when a read fails (0 or false, serve the cached entry), and after one timeout the isolate skips tag reads for 60 s. An admin edit can therefore show late on a page for up to a minute in that isolate. `writeTags` is not touched. Each absorbed hang leaves an empty object named by its time under `diagnostics/tag-cache-timeouts/` in the cache bucket (no path, tag or visitor data), and `/api/health` shows the last 24 hours as `tagCacheTimeouts24h` (a number, or null when it cannot be counted; it never changes `ok`). Way back: revert the merge commit and ship it alone through the by-hand target production; the marker objects can stay.

## D1 functions in code (OPS-364, part 2a of OPS-353)

`src/lib/db/d1Rpcs.ts` ports the six Postgres functions the app calls through
`rpc()`, registered by name in `RPCS` (`d1Client.ts`) with the same argument
names and result shapes as PostgREST: `bump_rate_limit` (one upsert),
`claim_content_topics` (one UPDATE that still checks `status = 'queued'`, in
place of row locking: D1 runs one statement at a time), `content_health_issues`
and `content_health_issues_unguarded` (same checks and order as migration 0031;
in D1 mode `content_health_issues` has no `is_admin()` guard, the caller's admin
gate is the check until OPS-404), `bump_error_count` and `error_counts_recent`
(migration 0040). `rpc()` calls also take `.single()`, `.maybeSingle()` and
`.abortSignal()`, as the callers in `rate-limit.ts` and `health.ts` use them.
The `updated_at` and blog review-status triggers already exist in
`migrations/d1/0001_schema.sql`, so no code or migration is added for them.
Still on Supabase and not touched here: `src/lib/cloudflare/error-count.ts`
writes `bump_error_count` through Supabase's REST address; it moves with the
staging flip (OPS-366). `DATA_PROVIDER` stays unset everywhere.

## Lead pointers (OPS-372)

After an enquiry is stored, the site sends ONE pointer to the Crew's Leads board (Notion) through the `LEADS` service binding (`crew-intake`, entrypoint `MmgLawIntake`; `wrangler.jsonc`). The pointer holds a source word (Form or Text), a short kind, the stored row's id, a link to `/admin/leads/[id]`, the received time and the reply-due time (15 minutes, `SLA_TARGET_MINUTES`). It holds no name, phone, email or message text, and the site holds no key. First replies from the admin page mark the row Replied on the board. A text from a number with no lead is now kept as a lead (source Text) instead of dropped.

- **A pointer never fails a submit.** The row is stored first; the pointer goes after the response. A refused or missing binding leaves a marker in the Worker's private R2 bucket (`lead-events/pointer-failed/[day]/[id].json`, id and time only). An enquiry or text the database refused leaves `lead-events/not-stored/…`. The markers need no migration and are still written when the database is down.
- **`/api/health` has an eighth key**, `leads`: `lastStoredAt` (time of the last stored non-spam enquiry), `failedStores24h` and `failedPointers24h`. `null` means not counted (no bucket, an error or no answer in 3 seconds). The counts never change `ok`, `status` or the 503.
- **Staging proof.** `LEADS_REHEARSAL=1` is set on staging only: every pointer is marked a rehearsal on the board, and `POST /api/cron/lead-pointer-selftest` sends one (3 an hour) and answers `{ ok, pageId }`. It answers 404 where `LEADS_REHEARSAL` is not 1. The staging deploy calls it after its deploy steps (`continue-on-error`, so a board outage cannot fail a deploy) and prints `lead pointer selftest: ok page [id]`.
- **Before it works on production**, `crew-intake` must be deployed with the `MmgLawIntake` entrypoint (AlwayzLegit-Crew OPS-373 and the follow-up). Until then the binding is missing at deploy time; check the receiver first. This change adds no secret and no Supabase migration.

## Google Ads conversion file (OPS-662)

`/admin/leads` has a month field and a **Google Ads file** button next to **Export CSV**. It downloads `mmg-google-ads-conversions-YYYY-MM.csv` from `GET /admin/leads/ads-conversions?month=YYYY-MM` (owners and staff only; an intake account gets a 403 and no file, as for **Export CSV**, and sees neither button; a signed-out request is sent to the sign-in page).

- **What is in the file.** Three columns and nothing else: `Google Click ID`, `Conversion Name`, `Conversion Time`. One row for each lead that has a click id (`gclid`) and whose status changed to *qualified* (Conversion Name `Qualified enquiry`) or *signed* (`Signed case`) inside the month, read from the audit log, both `status_change` and the leads table's `bulk_status_change` (UTC month). A lead appears once per name, at its first such change in the month. Spam and merged leads are left out. Times are written `yyyy-MM-dd HH:mm:ss+0000`. No name, phone, email or message is read.
- **No key is held.** Nothing is sent to Google from the site. The owner uploads the file by hand in Google Ads, Goals, Uploads.
- **First, the owner's step:** the two conversion actions `Qualified enquiry` and `Signed case` must exist in Google Ads (type: import, clicks) before the first upload, with those exact names.
- **Not covered:** gbraid and wbraid (OPS-670). Each download writes one audit row (`ads_conversions_export`, month and row count, no click ids).

## Reply drafts (OPS-379)

For each new stored, non-spam enquiry the site asks the Crew's shared AI Worker (`crew-ai`, entrypoint `MmgLawDrafts`, its own 50 cent day, OPS-378) for ONE draft reply and keeps it in the private bucket the app already binds (`NEXT_INC_CACHE_R2_BUCKET`) as `lead-drafts/[leadId].json`: `{ body, createdAt, usedAt }`. No table, no migration. The admin lead page shows an unused draft above the compose box with **Use draft** (fills the box; the attorney edits it and presses the existing Send) and **Dismiss**. **Nothing is ever sent to a visitor by this code.**

- **Binding.** `CREW_AI_DRAFTS` (service `crew-ai`, entrypoint `MmgLawDrafts`) in `wrangler.jsonc`, production and staging. The site holds no AI key and no budget: past the day's 50 cents `crew-ai` answers `{ ok: false, reason: "budget" }` before any API call, and then no draft is made and the lead is unchanged.
- **When.** In the same after-response task as the OPS-372 pointer, after it, and only when the pointer reached the board (the board row is then moved to Draft ready with `updateLead`). Spam gets none, a lead that was not stored gets none, a text from an unknown number gets none. The draft is built from the values the form route already holds, so it does not read the database that fails part of the day.
- **What goes to the model.** One user message of at most 1,000 characters: first name, matter, city, incident date and what the person wrote, with any email address or phone number taken out. `src/lib/leads/draft-rules.ts` holds the system text (no legal advice, no outcome, no fee beyond "No recovery, no attorney fees or case expenses", thanks, confirms receipt, asks for a good time, gives `FIRM.phone`).
- **A fixed check in code** refuses a stored draft that holds a dollar figure, a percentage, "guarantee", a promised outcome, a case value, a deadline, an email address or a phone number other than the firm's. Then no draft is shown.
- **Never a note to the staff.** An enquiry that says it is only a test, or is an advert, gets no reply: the model answers `NO REPLY` and nothing is kept (reason word `no reply needed`). A text that is a note to the intake team or the attorney, or that never says "you", is refused by the same fixed check (`rule: staff note`). A note an older version stored is neither shown nor sent. When there is no draft and no one has written to the person yet, the lead page and the Needs approval card say why in one sentence (`src/lib/leads/no-draft.ts`, from the markers below).
- **Fail soft.** No binding, no bucket, budget, an error line, a timeout (20 s) or a broken rule: nothing is stored, `updateLead` is not called and only a reason word is logged.
- **Staging proof.** `POST /api/cron/lead-pointer-selftest` with the body `{"case":"reply-draft"}` (staging only, 3 an hour of its own) sends one rehearsal pointer, drafts for a made-up enquiry into `lead-drafts/selftest-[8 hex].json` and moves that board row to Draft ready. The staging deploy prints `reply draft selftest: ok page [id], [n] characters` (`continue-on-error`).
- **After-response rehearsal and why a draft failed (OPS-728).** The same selftest also drafts twice more after its answer is sent, the way the enquiry route does (`runAfterResponse`), no board row moved: `selftest-after-[8 hex]`, an ordinary enquiry with no matter and no city (the stored text must name neither), and `selftest-note-[8 hex]`, an enquiry that says it is a test (no draft is the right answer, so no object is stored). Every draft the site asks for, real or rehearsal, leaves a small marker in the private bucket, `lead-events/draft-ok/`, `lead-events/draft-none/` (no reply was needed: counted as neither) or `lead-events/draft-failed/` (an id, a time and, for a failure, one reason word such as `no text: no end`, `no text: error line`, `timeout`, `budget`, `no binding`). `GET /api/health` shows them as `leads.drafts24h` (`{ ok, failed }` over 24 hours) and `leads.lastDraftFailure` (`{ reason, at, rehearsal }`, `rehearsal` true for a selftest id). Read it at least 60 seconds after the staging deploy step. Never any text a visitor typed or the model wrote.
- **Before it works anywhere**, `crew-ai` must be deployed with the `MmgLawDrafts` entrypoint (AlwayzLegit-Crew OPS-378, Done). Until then the binding is missing and no draft is made.
- **Way back.** Revert the commit and deploy. Objects under `lead-drafts/` can stay or be removed.

## Intake prep (OPS-497)

For each new stored, non-spam enquiry the site can ask `crew-ai` (the same `CREW_AI_DRAFTS` binding, its own 50 cent day) for ONE staff note and keep it in the private bucket as `lead-prep/[leadId].json`: `{ likelyArea, dates, createdAt }`. No table, no migration. The admin lead page shows it in an "Intake prep (staff only)" card: the matter the person picked (or, when they picked none, the model's read of what they wrote, marked "AI read, check it"), the dates they wrote as exact quotes, and the intake checklist items still open (this last part needs no AI and shows with the flag off). **It is never shown or sent to the person**, says nothing about whether there is a case, a value, a deadline or a law, and the attorney decides.

- **Flag.** `LEAD_INTAKE_PREP` is `"1"` in the staging vars of `wrangler.jsonc` only. Production makes no call until the owner turns it on (one line at the top level, then a deploy).
- **What goes to the model.** One user message of at most 1,000 characters (no name, email address or phone number) and one tool, `intake_prep`, so the model answers with an enum and quotes, never prose. `src/lib/leads/intake-prep.ts` holds the system text, the tool and `checkPrep`: a likely matter is kept only when the person picked none and it is one of the site's slugs, and a date is kept only when its quote is found word for word in what the person wrote.
- **When.** In its own after-response task (`leads-intake-prep`), made from the values the form route already holds. A lead that already has a note is not asked again. Failures are soft: no note, a reason word in the log.
- **Privacy.** The note is deleted with the lead's reply draft when the owner deletes a lead's personal data (`privacy-actions.ts`).
- **Staging proof.** `POST /api/cron/lead-pointer-selftest` with `{"case":"intake-prep"}` (staging only, 3 an hour of its own) rehearses two made-up enquiries through the real code and binding, reads them back and deletes them. The staging deploy prints `intake prep selftest: likely A [slug], dates A [n] verbatim yes, dates B 0, open items 6, stored yes, deleted yes` (`continue-on-error`).
- **Way back.** Set the flag to `"0"`, or revert the commit. Objects under `lead-prep/` can stay or be removed.

## Phone alerts for the desk (OPS-495)

The admin installs as an app ("MMG Law Firm Desk", scoped to `/admin`) and can send a phone alert to each admin who turned alerts on. Alerts use Web Push with VAPID (RFC 8030, 8291, 8292), written on WebCrypto in `src/lib/push/` with no package. **An alert never holds a name, phone number, email or message text**: only the kind of matter, the city, the call-back time and a link into `/admin`, and digit runs are scrubbed out before sending. The audit log gets one row per alert with counts only.

- **What sends an alert.** A new stored, non-spam enquiry (after the pointer and the reply draft, and it says when a draft is waiting for approval); a text from an unknown number kept as a lead; a text from a known lead; a held enquiry replayed into `leads`; the late call-back check (`/api/cron/sla-alerts`). A failed alert never fails a submit, a text or a cron.
- **Devices.** Each admin presses **Alert this phone** in Settings, and **Send a test alert** to check it (the test works while lead alerts are off). A device is stored in the app Worker's private bucket (`NEXT_INC_CACHE_R2_BUCKET`) as `push-devices/[32 hex].json`: owner, push address and keys. No table, no migration. Push addresses are accepted only on the known push services (Google, Mozilla, Apple, Microsoft). A device the push service reports gone (404 or 410) is removed. The service worker (`/desk-sw.js`) renews a changed subscription through `POST /api/admin/push-device`.
- **On a phone.** Android (Chrome): open `/admin`, press **Install** in the bar or the browser menu, then **Alert this phone**. iPhone (iOS 16.4 or later): open `/admin` in Safari, Share, **Add to Home Screen**, open the desk from the Home Screen and only then press **Alert this phone** (Safari in a tab cannot take alerts).
- **Keys.** The pair is a Worker secret (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`), made on the deploy runner by the step "Phone alert keys" (`scripts/deploy/vapid-keys.mjs`) the first time a target has alerts on, and put straight onto the Worker. No person and no log sees the private half. An existing pair is never replaced: every phone is tied to it, and a new pair silences them all until each presses **Alert this phone** again.
- **The switch.** `PUSH_ALERTS` in `wrangler.jsonc`, per target (a var set anywhere else is wiped by the next deploy). Staging and production both have `"on"` (production since the go-live change, Dec 18). A target with no such line shows "alerts are not set up" on the Settings card and sends nothing.
- **Staging proof.** `POST /api/cron/lead-pointer-selftest` with `{"case":"phone-alert"}` (staging only, 3 an hour of its own) runs the real sender with the Worker's keys and switch against a made-up device, checks the signature and decrypts the alert inside the Worker, and saves and removes one made-up device in the real store. Nothing reaches a push service or a phone. The staging deploy prints `phone alert selftest: keys yes, switch on, sent ok, signed yes, decrypted yes, audit 1, store yes` (`continue-on-error`).
- **Going live on production** was one line, `"PUSH_ALERTS": "on"` in the top-level `vars`, in its own pull request, merged and deployed on the owner's yes (Dec 18). That deploy makes production's keys. Then each admin adds their phone on `www.mmg-lawfirm.com/admin/settings`.
- **Way back.** Remove the `PUSH_ALERTS` line and deploy: nothing is sent and devices stay stored. To forget every phone, delete `push-devices/` in the bucket.
- **Another client.** `src/lib/push/` holds no firm detail: the desk name comes from `FIRM` in `src/lib/constants.ts`, and the notes in `notes.ts` are the only lead-specific words. Another site copies `src/lib/push/`, the service worker, the manifest and the Settings card, and gets its own keys from its own deploy.

## Admin sign-in on Better Auth and D1 (OPS-365, part 3 of OPS-353)

The admin sign-in can run on Better Auth with the sessions, users and one-time links in D1, as The Look's does. It changes nothing that runs: `AUTH_PROVIDER` is unset, so production and staging keep Supabase Auth, and `/api/auth/ba/*` answers 404.

**The switch.** `AUTH_PROVIDER=better-auth` (exactly that value; anything else is Supabase). It also needs `DATA_PROVIDER=d1`, because the admin gate reads `admin_profiles` from the same database; without it the first sign-in throws a clear error. Every caller goes through `src/lib/auth/session.ts`, which holds the Supabase calls it always made and the Better Auth ones; `src/lib/auth/provider.ts` reads the variable on every call.

**The tables.** `migrations/d1/0002_auth.sql`: `auth_users`, `auth_sessions`, `auth_accounts` (the bcrypt hash is `password`, provider `credential`) and `auth_verifications` (invite and reset tokens). Tables and indexes only, so it is an additive migration; `admin_profiles` is not touched. `auth_users.id` is the Supabase auth user id, kept as it is, so `admin_profiles.user_id` and every `assigned_to`, `author_id` and `created_by` stay valid. It is not applied anywhere yet: the Merge captain files the additive-migration row for staging D1 `mmg-law-staging` after the merge.

**What OPS-366 must place for the staging flip.**

- A Worker secret `BETTER_AUTH_SECRET`, at least 32 characters (the code refuses to start without it). It signs the session cookie.
- `AUTH_PROVIDER=better-auth` and `DATA_PROVIDER=d1` on the staging Worker, and the D1 binding `DB`.
- `BETTER_AUTH_URL` only if the site URL differs from `NEXT_PUBLIC_SITE_URL` (Better Auth checks the Origin of its POST requests against it).
- The copy of `auth.users`: `authRowsFromSupabase()` in `src/lib/auth/import-users.ts` maps the rows. A user whose hash is bcrypt (`$2a$`, `$2b$`, `$2y$`) moves with the hash and signs in with the same password. A user with no hash (an invite never finished) or another format is returned in `needInvite` and gets a new invite after the flip.

**How it behaves.**

- Sign-in: email and password only, no self sign-up. Bcrypt cost 12 for new hashes, 10 to 72 characters. The error text stays "Incorrect email or password." A session is refused for a user without an `admin_profiles` row or with `banned_until` in the future. Rate limits: 10 per email and 30 per address, each in the fixed one-hour window of `checkRateLimit` (the Supabase path has none on sign-in).
- Sessions: 8 hours, refreshed after 1 hour, cookie `mmg.session_token` (HttpOnly, Secure in production, SameSite Lax). `src/proxy.ts` trusts the signed cookie for 5 minutes without a database read; `requireAdmin()` checks the database on every admin render, so "sign out other devices" and a password change take effect there at the latest.
- Links: one-time, 32 random bytes, only the SHA-256 stored, read by a `DELETE ... RETURNING` so two requests cannot both win. Reset 1 hour, invite and magic link 72 hours. They go to `/auth/callback?token=...&type=...&next=...`; the Supabase path keeps `token_hash`. A new link for the same user and type retires the old one.
- Reset: the link opens no session. `/auth/callback` exchanges it for a reset ticket (30 minutes, one use, stored hashed) in the HttpOnly cookie `mmg-reset`, which only `/reset-password` reads; nothing else in the admin opens until a new password is saved and the admin signs in with it.
- Password change in Settings: asks for the current password, 10 tries an hour. An admin with no password (signs in by emailed link) gets a button that mails a reset link to their own address instead. The first password after an invite needs none. Every save ends the user's other sessions and unused links.
- Audit log: `reset_link_requested`, `reset_link_used`, `invite_link_used`, next to the sign-in ones. Written after the answer and for admins only, so a request still says nothing about an address; the link and the token are never in the row.
- The worker account has no mailbox, so its reset mail goes where its sign-in link goes (`WORKER_MAIL_FORWARD_TO`), or nowhere when that is unset.
- `pnpm bootstrap-owner --provider better-auth --email ... --name ...` prints three SQL statements and the invite link, for you to run by hand with `wrangler d1 execute`.

**Proof in CI.** The job "D1 data layer" applies `0002_auth.sql` in the smoke test itself and now prints `d1 smoke: 9 of 9` (steps 8 and 9: an imported user signs in and gets a session row; a recovery token works once; steps 6 and 7 are OPS-364's). Only the comment in the workflow file changed; the older "N of 5" and "N of 7" lines above are as they were.

**Way back.** Nothing turns this on: unset `AUTH_PROVIDER` on the Worker (it is unset today), or revert the merge. The `auth_*` tables can stay empty.

## Media storage on R2 (OPS-465, part 4A of OPS-366)

Every file the admin stores or lists goes through one port, `src/lib/storage/provider.ts`, behind the switch `STORAGE_PROVIDER`. This part changes nothing that runs: the variable is unset everywhere, and with it unset every call is the Supabase Storage call it was before.

**The switch.** `STORAGE_PROVIDER=r2` (exactly that value; anything else is Supabase).

- Supabase (default): uploads, listing, deletes and public URLs go to the Supabase buckets `media` and `attorney-headshots`, as before.
- r2: the same calls go to the R2 binding `MEDIA`, and the site serves the files itself at `/media/[key]` (`src/app/media/[...key]/route.ts`). With no binding every call fails with a message that names wrangler.jsonc.

**Key layout in R2.** The `media` bucket's files keep their names (`hero.webp`). Every other bucket's files get the bucket name as a prefix (`attorney-headshots/mihran/123.jpg`). The copy of the safety export into the staging bucket (OPS-466) must use this layout.

**Stored URLs.** Rows in the database hold full Supabase public URLs (attorney headshots, blog hero images, images inside post bodies). With `STORAGE_PROVIDER=r2` they are mapped to `/media/...` where they are read (`resolveMediaUrl` in `src/lib/media.ts`, used by `src/lib/data/blog.ts`, `src/lib/data/attorney.ts` and the admin attorney pages). The rows themselves are not rewritten.

**Read at render time.** `STORAGE_PROVIDER` is read when a page renders, not when a module loads, so the flip needs it in the Worker's environment and in the build environment of the pages that are built ahead of time. Part C (OPS-467) does the flip together with the `MEDIA` binding in wrangler.jsonc, for staging first.

**Cache and safety of /media.** One hour with an ETag (the freshness Supabase's public bucket gave; the admin can re-import an image under the same name, so it is not immutable). Because the files now come from the site's own origin, every response carries `X-Content-Type-Options: nosniff` and a Content-Security-Policy that allows no script, so an uploaded SVG cannot run code on the site. A key with a backslash, an encoded slash or an empty segment answers 400; a missing key answers 404. The route is left out of `src/proxy.ts`, so an image request never starts a session refresh.

**Way back.** Revert the merge commit. With `STORAGE_PROVIDER` unset nothing live changes, so a revert is safe at any time.

## Supabase safety export (OPS-430)

Part of OPS-353 (the move off Supabase). The database answers only part of the
day (OPS-345), and no copy of the firm's data exists outside Supabase until
OPS-366's copy runs. This export keeps one in a private R2 bucket, read from
outside, in the first window the database answers.

**What it holds.** `workflow: Supabase safety export`
(`.github/workflows/supabase-export.yml`, script `scripts/supabase-export/export.mjs`)
writes `exports/[UTC stamp]/` in the bucket `mmg-law-supabase-export`:
`tables/[name].json` for every public table (27 expected; the run prints how many
PostgREST lists and names any difference), `auth-users.json`,
`storage-[bucket]-part-NNN.tar.gz` and `storage-[bucket]-index.json` for each
Storage bucket (`attorney-headshots`, `media`), and `manifest.json` with exact row
counts per table, the Auth user count, files and bytes per bucket, and a sha256
for every object. `exports/latest-complete.json` points at the newest complete
export and is written last, after every file and the manifest were read back
(size and sha256). A run that stops earlier leaves a folder with no manifest and
no pointer: that folder is not an export.

**It holds client personal data.** The bucket stays private: never bound to a
Worker, no `r2.dev` address, no custom domain. The script reads both settings
before it touches Supabase and refuses (`refused: ... is public`, or
`refused: bucket mmg-law-supabase-export not found`) otherwise. Creating the
bucket is a Cloudflare account change outside the Crew (OPS-431). The repo is
public, so the log is too: names, counts, sizes, yes or no, never a row value,
host or key.

**Read-only.** The client in `export.mjs` sends only `GET /rest/v1/*`,
`GET /auth/v1/admin/users`, `GET /storage/v1/bucket`,
`POST /storage/v1/object/list/*` and `GET /storage/v1/object/authenticated/*`.
Any other request throws before it leaves the machine (tested). Nothing writes to
Supabase.

**Password hashes are not in it.** The Admin API never returns
`encrypted_password`, and no secret the repo holds reaches the `auth` schema (a
`DATABASE_URL` secret would, and is the owner's). The manifest says
`hashes: false`. OPS-365's `import-users` sends a user without a hash a new invite
after the move, so only a password is lost.

**When it runs.** On a schedule every 2 hours (`17 */2 * * *`) and by hand
(Actions, Supabase safety export, Run workflow; run it from main).

- A scheduled run ends at once with `already complete: exports/[stamp]/ is N hours
  old, ...` only while the newest complete export is under 24 hours old (MMG-12).
  Before, any complete export stopped every later run, so the single snapshot of
  Nov 29 was the only copy. Now the first scheduled run after 24 hours exports
  again: about one fresh export a day.
- The 7 newest complete exports are kept. After a new export, its manifest and
  the pointer are read back, the oldest beyond 7 is deleted: its objects (named by
  its own manifest) first, its manifest last. `exports/index.json` lists the
  complete exports. A delete that fails is tried again by the next run and never
  fails a good export. Folders left by a run that stopped early have no manifest
  and are not touched.
- If the database answers neither of two probes 30 seconds apart, the run prints
  `database not answering, no export this run` and ends green while the newest
  complete export is at most 48 hours old. Past 48 hours the run FAILS (red) with
  `database not answering and the newest complete export is N hours old (limit
  48): the backup is stale`, every 2 hours, until an export succeeds.
- A database that goes down mid-export fails the run (red). Nothing is marked
  complete; the next scheduled run tries again.
- Hand start inputs: `mode` preflight (default: reads and counts, uploads nothing,
  downloads no file) or export; `force` yes exports again even when a complete
  export exists.

**Reading a manifest.**
`pnpm exec wrangler r2 object get mmg-law-supabase-export/exports/[stamp]/manifest.json --remote --pipe`
(or open it in the Cloudflare dashboard). The last log line of a good run reads:
`export complete: exports/[stamp]/ tables N of N, rows R, auth users U (hashes no), files F (...), read back ok`.

**How to stop it.** Remove the `schedule:` block from the workflow, or disable the
workflow in Actions. To drop the exports, delete the bucket's objects in the
Cloudflare dashboard (deleting data is the owner's).

**Tests.** `node --test scripts/supabase-export/export.test.mjs`, also a step of
`ci.yml` ("Export tests"). Fakes only: no network, no Cloudflare, no database.

## Staging copy (OPS-466)

Part 4B of OPS-366, part of OPS-353 (the move off Supabase). Supabase has failed
since 2026-11-29, so staging gets the firm's data from the safety export (OPS-430),
not from the live project.

**What it does.** `workflow: Staging copy (MMG Law)`
(`.github/workflows/staging-copy.yml`, script `scripts/staging-copy/copy.mjs`)
reads `exports/latest-complete.json` and the manifest from the private bucket
`mmg-law-supabase-export`, checks every file against the manifest's sha256, and
loads:

- every table into the staging D1 database `mmg-law-staging`, parents before
  children (foreign keys, from `src/lib/db/d1Schema.generated.ts`), one upsert
  statement per row (`ON CONFLICT` on the primary key, never `INSERT OR REPLACE`,
  because a replace deletes the old row and cascades into its child rows);
- the Auth users into `auth_users` through `authRowsFromSupabase`. The export has
  no password hashes, so no `auth_accounts` row is written and every user is
  counted under `invites`. The tool sends no mail: the invites go out after the
  flip, as in `src/lib/auth/import-users.ts`;
- every media file into the staging bucket `mmg-law-media-staging`, with a content
  type. The `media` bucket's keys are kept as they are, any other bucket's keys get
  its name as a prefix (the rule of `r2Key` in `src/lib/storage/provider.ts`, OPS-465).

**Targets.** The database and bucket names are constants in the script (`TARGETS`):
`staging` (masked, MMG-M5), `production` (OPS-367, see "Production cutover") and
`local-fixture` (CI). Any other `COPY_TARGET` ends with `refused: unknown target`. The workflow runs from main
only, has no pull request trigger, and holds only `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`, no Supabase key.

**How to run it.** Actions, Staging copy (MMG Law), Run workflow, from main.

1. `dry_run` true (the default). Reads the export, checks every checksum and that
   staging D1 has the tables, reads the staging keys back with SELECTs
   (`dry run: read back staging keys, 27 tables in 6 queries, [K] keys`, OPS-554),
   prints `dry run: would write N rows in 3 tables ...` and `dry run: nothing written`.
   Nothing is written.
2. `dry_run` false. Loads, then reads both sides back. It prints, for each table,
   `table [name]: export [n], d1 [n], match yes` (counts and a checksum of every
   row's primary key), then `auth users: export 6, d1 6, invites 6`,
   `media: export 176, r2 176, match yes` (every file is read back and its sha256
   compared) and `copy complete`. Any mismatch exits non-zero. The true numbers are
   those the export's manifest holds on the day.

**It needs, before the real run.** `migrations/d1/0001_schema.sql` and
`0002_auth.sql` applied to `mmg-law-staging` (OPS-457, done by Claude in chat). If
`auth_users` is missing the tool says `refused: staging D1 lacks the auth tables,
apply 0002_auth.sql (OPS-457)`. If the token may not edit D1 or write R2 it says
`refused: the token may not edit D1` or `may not write R2`: that needs the token's
scope changed, which is the owner's.

**The log is public** (the repo is public): table names, counts, yes or no, never a
row value, email or file name. A row above D1's 100 KB statement limit is refused
by table name. A generated column is never written (`blog_posts.word_count`,
computed by D1; the log says `1 generated column left to D1`). Verify reads the keys
in groups of at most 5 tables, because D1 refuses a compound SELECT with more than 5
terms. A failed load file keeps wrangler's raw text (token replaced) privately under
`diagnostics/[run stamp]/load-file-N.txt` in the export bucket and prints only that
key and its length, which Claude in chat reads through the Cloudflare connector
(OPS-554).

**Way back.** The tool changes nothing until a person runs it. A bad staging copy is
undone by running it again (same values) or by re-applying the migrations to an
empty staging database. Production is never a target. To undo the merge, revert it.

**Tests.** `node --test scripts/staging-copy/copy.test.mjs` (a made-up export from
`scripts/staging-copy/fixture.mjs`, an in-memory SQLite built from the real
migrations, fake R2 calls), a step of `ci.yml` ("Staging copy tests"). The CI job
"D1 data layer" also runs the tool against wrangler's local D1 and local R2 and
prints `copy fixture: 3 tables match, 2 users, 2 files`.

## Staging on D1 (OPS-467, part 4C of OPS-366)

Staging runs on its own database and its own media bucket, with Better Auth for the
admin. Production does the same with its own database and bucket since the cutover
(OPS-367).

**What is flipped (staging only).**

- `wrangler.jsonc`, `env.staging`: the D1 binding `DB` (database `mmg-law-staging`),
  the R2 binding `MEDIA` (bucket `mmg-law-media-staging`) and the variables
  `DATA_PROVIDER=d1`, `AUTH_PROVIDER=better-auth`, `STORAGE_PROVIDER=r2`. Crons stay
  off on staging. The top level (production) names none of these, and
  `src/lib/db/stagingConfig.test.ts` fails if it ever does.
- `.github/workflows/cloudflare-deploy-target.yml`, step "Build Worker": `DATA_PROVIDER`
  and `STORAGE_PROVIDER` (not `AUTH_PROVIDER`: it is read on every request, the Worker gets
  it from `wrangler.jsonc`, and in the build it makes the prerender of an admin page ask
  for a `DB` binding that a build does not have; found by staging run 47749088106),
  plus `BUILD_D1_ACCOUNT_ID`, `BUILD_D1_API_TOKEN`, `BUILD_D1_DATABASE_ID`
  and `BUILD_D1_DATABASE_NAME`, only when the target is staging (production gets empty
  strings). The account id and token are the job's own `CLOUDFLARE_*` secrets: no new
  key. Since OPS-367 these values come from the step "Providers"
  (`scripts/deploy/providers.mjs`), which reads them from `wrangler.jsonc` for the target;
  see "Production cutover (OPS-367)".
- `GET /api/health` gains a ninth key, `db`, `"d1"` or `"supabase"`: one word, no data.
  It is the only way to tell from outside which database an environment reads.

**Why the build needs its own client.** Pages such as locations, practice areas and the
blog are built ahead of time, while `next build` runs in CI. There is no Cloudflare
request context then, so no `DB` binding. With `DATA_PROVIDER=d1` and `NEXT_PHASE` equal
to `phase-production-build`, `src/lib/db/provider.ts` hands out a read-only client over
Cloudflare's D1 HTTP API (`src/lib/db/d1Http.ts`, ported from JetNine's OPS-533). It
refuses anything that is not a `select` or a read-only `with` before sending a request,
and its errors name the HTTP status and Cloudflare's error code, never the SQL, the
parameters or the token. The build log prints one line, `build d1: mmg-law-staging, read
only`. With any of the four variables missing, the build falls back to the binding, as
before.

**Not done here.** No `migrations_dir` and no migration step: `0001_schema.sql` and
`0002_auth.sql` were applied by hand, so wrangler's `d1_migrations` table is empty and an
apply would run them again. The staging copy (OPS-466) loads the data. The admin users
get new invites after the flip (the export has no password hashes). The Worker's 5xx
counter (`cloudflare/worker.ts`) writes to the `DB` binding when `DATA_PROVIDER=d1`
(OPS-367), and through Supabase REST otherwise.

**Order of events.** Run the staging copy first (`dry_run` false, it must print `copy
complete`), then start "Cloudflare deploy" with target `staging` on this branch.

**Proof from outside.**

1. The "Build Worker" log prints `build d1: mmg-law-staging, read only` and the build ends.
2. `https://staging.mmg-lawfirm.com/api/health` answers 200 with `"status":"healthy"` and
   `"db":"d1"`.
3. A `/media/` URL taken from the attorney page's JSON-LD image (or the first one on
   `/blog`) answers 200 with an `image/*` content type.
4. `https://staging.mmg-lawfirm.com/api/auth/ba/ok` answers 200 (it answers 404 while
   `AUTH_PROVIDER` is not `better-auth`).
5. The production health answer shows `"db":"supabase"` once a production deploy of this
   commit exists.

**Way back.** Revert the merge, or remove the three variables from `env.staging` and run
"Cloudflare deploy" with target `staging`: staging then reads Supabase again. Production
is not touched by this change.

## Row-level security in D1 mode (OPS-404, part 2b of OPS-353)

Postgres filtered every read and write of the anon key and of a signed-in admin
with 53 policies in force on 27 tables (replaying `supabase/migrations`, the
do-block of `0039_intake_read_only.sql` included; 49 is the number of
`create policy` texts). D1 has no row-level security, so in D1 mode the client
applies the same rules itself. Nothing runs this until `DATA_PROVIDER=d1` is set
(OPS-366 on staging): the default provider is still Supabase and production and
staging behave as before.

- `src/lib/db/policies.ts`: the `POLICIES` list, one entry per policy
  (table, name, operation, USING, WITH CHECK, source migration), and the
  functions the client calls (`readFilter`, `checkWrite`). Postgres semantics
  kept: permissive policies OR together per operation, USING picks the rows a
  read, update or delete touches, WITH CHECK tests rows written (42501 and HTTP
  403 on a refusal), a table with no policy is closed, the service role bypasses.
- Callers: `getServiceSupabase()` is the service role (no policy);
  `getServerSupabase()` is the signed-in admin, the role read from the session
  user's `admin_profiles` row (`src/lib/db/provider.ts`, `resolveSessionCaller`;
  no session or a failed lookup is anon, never admin); `getStaticSupabase()` is
  anon. `is_admin` = any `admin_profiles` row, `is_editor` = owner or staff,
  `is_owner` = owner.
- Embeds, filters on embedded columns and `!inner` joins apply the select policy
  of every table they reach, so an unpublished row cannot leak through a join.
- Known difference: an upsert whose conflict path hits a row the caller may not
  update leaves the row alone; Postgres raises an error there.
- To change a policy: change the migration and `POLICIES` together.
  `src/lib/db/policies.test.ts` replays the migrations and fails (and prints
  `policy map: N of N policies in force, T tables`) when the two differ.
- CI job "D1 data layer" now prints `d1 smoke: 11 of 11` (steps 10 and 11: anon
  sees only the live location page; an intake user's blog insert is refused with
  42501 while a staff user's passes).
- Way back: revert the merge. Nothing live uses it yet.

## Staging isolation (audit MMG-17)

Staging used the production Supabase project and its service-role key, and unmerged
branches were deployed to it by hand runs. One repository variable,
`STAGING_ISOLATED`, turns the fix on. **Until it is set to `1`, nothing changes:**
branches can still be deployed to staging by hand (the D1 proof runs of OPS-467 and
the copy rehearsals need that) and staging keeps the keys it has today.

**What the repository does once `STAGING_ISOLATED` is `1`.**

- `.github/workflows/cloudflare-deploy.yml`: a hand run with target `staging`,
  `rehearse-gate` or `front-staging` runs only from `main`. From any other branch the
  job `staging-branch-refused` fails with one line that says why. A push to `main` is
  unchanged.
- `.github/workflows/cloudflare-deploy-target.yml`, step "Staging isolation"
  (`scripts/deploy/staging-isolation.mjs`): for a staging deploy it also reads
  `wrangler.jsonc`. When `env.staging` names its own D1 database (binding `DB`, a real
  id), its own media bucket (binding `MEDIA`) and all three provider switches
  (`DATA_PROVIDER=d1`, `AUTH_PROVIDER=better-auth`, `STORAGE_PROVIDER=r2`), the three
  production data keys (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
  `SUPABASE_SERVICE_ROLE_KEY`) are withheld from the staging build and Worker, and the
  step "Remove production data keys from staging" deletes them from the staging Worker
  and reads the list back (names only).
- If the variable is `1` while `wrangler.jsonc` still has a placeholder or no staging
  database, a deploy from `main` prints a warning and hands the keys over as before, so
  the build does not break.
- Production is never touched by any of this.

**What the owner does, in this order.**

1. Finish the proof runs from branches first: they stop working at step 3.
2. Merge OPS-467 (pull request 273): it gives `env.staging` its D1 database, media
   bucket and the three switches. Run the staging copy and one staging deploy from
   `main`, and check `/api/health` on staging says `"db":"d1"`.
3. In GitHub, Settings, Secrets and variables, Actions, Variables: add the repository
   variable `STAGING_ISOLATED` with the value `1`. It must be a repository variable:
   the caller workflow reads it before any environment is chosen. From here on only
   `main` is deployed to staging.
4. Run "Cloudflare deploy" with target `staging` from `main`. The log must print
   `staging isolation: on` and `staging holds no production data key`.
5. In the GitHub environment `cloudflare-staging`, delete the three secrets named
   above if they are set there (they fall back to the repository secrets otherwise,
   which the workflow now withholds from staging).
6. In the same environment, set "Deployment branches" to `main` only. This is the only
   hard stop: a branch can change its own copy of a workflow file, so the checks in the
   repository stop the routine case, not a deliberate one.

**Still shared after this.** The staging Worker keeps the firm's Resend key and the
`LEADS` binding (marked as a rehearsal on the board). It no longer holds the firm's
notify addresses (OPS-495, Dec 16, 2026): every staging deploy withholds
`LEAD_NOTIFY_EMAIL` and `CONTENT_NOTIFY_EMAIL`, and the step "Remove the firm's notify
addresses from staging" deletes any left on the Worker and prints `staging holds no firm
notify address`. So a staging enquiry emails no one: no new lead email, no NOT STORED
email (a failed store on staging answers 500 and the front Worker holds the enquiry), no
content report. Production keeps both. The 5xx counter and the admin redirects read
Supabase REST directly and simply stop on staging once the keys are gone.

**Way back.** Delete the variable `STAGING_ISOLATED` (or set it to anything but `1`)
and deploy staging from `main`: the keys are pushed to the staging Worker again, and
branches can be deployed to staging by hand again.

**Tests.** `node --test scripts/deploy/staging-isolation.test.mjs` (also a step of
"Deploy skip check").

## Production cutover (OPS-367)

Production moves from Supabase to its own D1 database `mmg-law-production` and media
bucket `mmg-law-media` (both created Dec 8, 2026, empty), with Better Auth for the admin,
exactly as staging did in OPS-467. Supabase is not changed or deleted: it stays as it is
for 30 quiet days after the switch.

**The tools (merged before the window, they change nothing live).**

- `scripts/staging-copy/copy.mjs` takes `COPY_TARGET=production` (nothing masked) and
  `COPY_MODE=full|delta`. On a production write run an empty database first gets
  `migrations/d1/*.sql` (every statement `IF NOT EXISTS`). `full` is refused once the
  production database holds a key the export lacks (the site has written to it).
  `delta` inserts only the rows D1 lacks (`ON CONFLICT DO NOTHING`) and checks that
  every export key is in D1. The workflow runs a production write only in the job
  "Production copy", behind the `cloudflare-production` environment: the owner approves
  it like a production deploy. Dry runs read only and need no approval.
- `.github/workflows/cloudflare-deploy-target.yml`, step "Providers"
  (`scripts/deploy/providers.mjs`): the build's `DATA_PROVIDER`, `STORAGE_PROVIDER` and
  `BUILD_D1_*` come from `wrangler.jsonc` for the target (env.staging, or the top level
  for production). It refuses a switch without its binding, `better-auth` without `d1`,
  and production bound to staging's database or bucket.
- Step "Sign-in secret": when the target uses Better Auth and its Worker has no
  `BETTER_AUTH_SECRET`, the runner makes one (48 random bytes) and puts it on the Worker
  before the deploy. No person and no log sees it; an existing one is kept.
- `cloudflare/worker.ts`: the 5xx counter writes to D1 when `DATA_PROVIDER=d1`.

**The switch** (in `wrangler.jsonc` since its pull request) is one pull request that gives the top level of `wrangler.jsonc` the D1
binding `DB` (`mmg-law-production`), the R2 binding `MEDIA` (`mmg-law-media`) and the
variables `DATA_PROVIDER=d1`, `AUTH_PROVIDER=better-auth`, `STORAGE_PROVIDER=r2`, and
updates `src/lib/db/stagingConfig.test.ts`.

**The window** (late night Pacific, low traffic):

1. "Supabase safety export", hand run, `force` yes: a fresh export.
2. "Staging copy (MMG Law)", target `production`, mode `full`, `dry_run` true, then
   false (owner approves): must print `copy complete`.
3. Merge the switch; the push deploys staging. Production ships at the next daily release
   (or by hand, target `production`, if the window cannot wait), after the owner's approval.
4. Checks: `/api/health` answers `"db":"d1"`; `/api/auth/ba/ok` answers 200; a `/media/`
   image answers 200 `image/*`; a TEST enquiry reaches the Leads board and the firm's inbox.
5. "Supabase safety export" again, then the copy with mode `delta` (dry run, then write):
   any enquiry Supabase took between step 1 and the switch lands in D1.
6. The admins get new invites (the export has no password hashes).

**Way back.** Revert the switch and deploy: production reads Supabase again. Rows the
site wrote to D1 after the switch (leads, notes) are copied back to Supabase by hand
before the revert deploy, so nothing is lost. D1 Time Travel keeps 30 days of the
production database.

