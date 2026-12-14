# MMG Law Firm: working notes for agents

> **You are Claude Code.** Read "Current state" first: it is how the site runs today and wins wherever the older sections below disagree. The **Original spec** at the bottom is the October 2026 build handoff. Its non-negotiable constraints and hard rules (§0, §17) still bind every change. Deploy and operating detail lives in `DEPLOY.md`.

@AGENTS.md

---

## Current state (December 2026, audit MMG-M14)

### Hosting: two Cloudflare Workers, no Vercel

- **Front Worker** `mmg-law-firm-front` (`cloudflare/front.ts`, `wrangler.front.jsonc`) owns `www.mmg-lawfirm.com` and the apex. It serves stored pages from the R2 bucket `mmg-law-firm-cache` and calls the app Worker through a service binding.
- **App Worker** `mmg-law-firm` (`cloudflare/worker.ts`, `wrangler.jsonc`) is the Next.js app built by OpenNext. Crons are declared in `wrangler.jsonc` and mirrored in `src/lib/cron/schedules.ts` (a test keeps them equal); they run on production only.
- Deploys go through `.github/workflows/cloudflare-deploy.yml` and `cloudflare-deploy-target.yml`: staging first, a probe, then production behind the owner's approval click. Deploy only through these workflows, and never a branch to production.
- Vercel is retired (its rollback window ended Nov 24, 2026). Do not add anything that depends on it.

### Three provider switches

Unset means Supabase. Each is read through one module, never directly:

| Variable | Value that flips it | Module |
|---|---|---|
| `DATA_PROVIDER` | `d1` | `src/lib/db/provider.ts` |
| `AUTH_PROVIDER` | `better-auth` (needs `DATA_PROVIDER=d1`) | `src/lib/auth/provider.ts` |
| `STORAGE_PROVIDER` | `r2` | `src/lib/storage/provider.ts` |

- **Production** has all three set since the cutover (OPS-367): its own D1 `mmg-law-production` and media bucket `mmg-law-media`, bound at the top level of `wrangler.jsonc`. The deploy step "Providers" (`scripts/deploy/providers.mjs`) reads each target's providers from there and refuses production on staging's database or bucket. Supabase stays untouched for 30 quiet days as the way back; the cutover and the way back are in `DEPLOY.md`, "Production cutover (OPS-367)".
- **Staging** (`mmg-law-firm-staging` behind `mmg-law-firm-front-staging`, `https://staging.mmg-lawfirm.com`) runs all three: its own D1 `mmg-law-staging` and media bucket `mmg-law-media-staging`, no crons.
- Code must work in both modes. Where you need "can I query", call `isDataConfigured()` from `src/lib/db/configured.ts`, not `isSupabaseConfigured()`.

### Enquiries: never lost, never silent

- `POST /api/leads` validates, checks Turnstile and the rate limit, stores the lead, then emails the firm (retried, MMG-M9), sends a pointer to the Leads board (OPS-372) and asks for a draft reply (OPS-379), all after the response.
- When the insert fails, the enquiry goes to the firm by a "NOT STORED" email instead (OPS-347).
- When the app fails or is slow, the front Worker holds the enquiry in R2 under `held-leads/` (OPS-398) and a cron replays it into `leads` (OPS-399). Held copies expire after 7 days. `GET /api/health` reports `heldLeads` and `heldLeadsStale`.
- The health monitor (`scripts/health/`) reads the live site from outside and alarms on failures.

### Google Ads lead feed

- The public site sends Google no advertising signal from the browser, on purpose (ad storage denied, ads data redaction on, no advertising host in the CSP). Do not add a Google Ads tag or loosen those to count leads.
- Google Ads counts website enquiries from `GET /api/ads/conversions.csv` (`src/lib/ads/`): the stored `gclid`, a fixed conversion name and the stored time, nothing of the visitor. HTTP Basic, user `google-ads`, password the Worker secret `ADS_FEED_PASSWORD`; off (503) until that secret is set.
- A browser that sends Global Privacy Control, or has the Google Analytics opt-out, never has its click id kept (`src/lib/analytics/attribution.ts`, and `/api/leads` for `Sec-GPC: 1`). Keep that true for any new field that could reach the feed.
- Setup, the privacy page TODO and the way back are in `DEPLOY.md`, "Google Ads lead feed".

### Staging rules

- Staging is being cut off from the production database and keys (audit MMG-17, repository variable `STAGING_ISOLATED`). Add nothing that gives staging production data or keys.
- The staging copy (`scripts/staging-copy/`) loads a production export with client data masked (MMG-M5). Never load real enquiries into staging another way.
- A rehearsal never reaches production.

### Database schema: frozen on Postgres

Postgres (`supabase/migrations/`) schema changes are frozen until the cutover. A change that cannot wait goes into `migrations/d1/` in the same pull request, and `scripts/migrations/ledger.test.mjs` fails when a new Postgres migration has no D1 entry in its ledger (MMG-M17). Never write to a production database from a session.

---

## Critical platform notes (read every session)

### Next.js 16 (16.4.6, not 15)

The scaffold landed on Next.js 16, which the spec did not anticipate. Important breaking changes from Next.js 15 that this codebase honors:

- **Async Request APIs**. `cookies()`, `headers()`, `draftMode()`, `params`, and `searchParams` are all `Promise`s now — must be `await`ed. Use the generated `PageProps<'/route'>` / `LayoutProps<'/route'>` helpers.
- **`middleware.ts` → `proxy.ts`**. The file is renamed. The `proxy` runtime is `nodejs` only (no `edge`). Where the spec says "middleware", we use `src/proxy.ts`. Supabase SSR session refresh works fine on Node.
- **`generateSitemaps` / image-metadata `id` is a Promise**. Await it inside the generator function.
- **`next lint` is gone**. `package.json` runs `eslint` directly.
- **`revalidateTag(tag, cacheLife)` requires two args**. Use `'max'` for our infrequent content edits, or `updateTag` from a server action when read-your-writes is needed.
- **Turbopack is the default** for `dev` and `build`. Don't add `--turbopack`.
- **`images.qualities` default is `[75]`**. If we ever pass a non-75 `quality`, configure it in `next.config.ts`.

### Stack snapshot

| Layer | Version |
|---|---|
| Next.js | 16.4.6 (App Router, Turbopack) |
| React | 19.2.4 |
| TypeScript | 5.9 (strict) |
| Tailwind | 4.3 (`@theme` syntax in `globals.css`) |
| shadcn/ui | base-nova preset, native HTML primitives (not Radix) |
| Supabase | `@supabase/supabase-js` 2.105, `@supabase/ssr` 0.10 |
| Forms | react-hook-form 7.75 + Zod 4.4 |
| Email | Resend 6 |
| Icons | lucide-react |
| Fonts | Inter (body) + Fraunces (display), via `next/font` |
| Package manager | pnpm 9.15 |

### shadcn note

The CLI installed the `base-nova` style. Components like `Label` are native `<label>` elements (no `@radix-ui/react-label`). `form.tsx` was hand-written (the registry's `form` didn't ship with the preset) using react-hook-form + the native `Label`.

### Working-directory note

The repo root is `C:\Users\jetni\Desktop\MMG Law` (the directory name has a space, which means we cannot rename the npm package after `mmg-lawfirm`). The `package.json` `name` stays `mmg-lawfirm`.

---

## v3 redesign (Oct 2026) — overrides §11 design system for public pages

The public site is the Claude Design handoff "Redesign v3" (merged, live):

- **Brand (public site only):** charcoal `#12171b`, gold `#e8c384` / bronze `#8a5a1c`, ivory `#f8f4ed`; Georgia → Libre Baskerville serif, Lato for eyebrows. Tokens are scoped to `.theme-v3` (marketing layout) in `src/components/v3/v3.css`; the admin keeps the original navy palette.
- **Specialties:** car, truck, motorcycle accidents lead the nav (`src/lib/v3/nav.ts`).
- **Pages:** `src/lib/v3/pages.ts` is the registry (paths, titles, breadcrumbs, sitemap). Generated page bodies live in `src/components/v3/pages/*` (from `tools/v3-design/`, see its README). New guides are served by `src/app/(marketing)/[guide]/page.tsx`.
- **Approved by the user:** the AI portrait rendition of Mihran in the design, and the claim "No recovery, no attorney fees or case expenses."
- Page copy from the handoff carries `TODO(human): attorney review required`.

## Build history

Groups A to E of the original spec (§8) are built and live. New work goes through a pull request to `main`; if a decision affects more than one area, stop and ask the human before proceeding.

---

## Original spec (October 2026; the current state above wins where they differ, the hard rules still bind)

### 0. Project context

**Client**: MMG Law Firm — solo personal-injury practice run by attorney Mihran M. Ghazaryan (CA Bar #311455), based in Glendale, CA. Existing site: `mmg-lawfirm.com`.

**Goal**: Rebuild as a modern Next.js site optimized for California-statewide local SEO (county + city + practice-area pages) with a custom admin for lead management. Strategic decision is locked: **single domain, subfolder architecture, no multi-domain network.**

**Non-negotiable constraints**:
1. Single domain: `mmg-lawfirm.com`. No subdomains for content. No 58-domain network.
2. Every public-facing page must be California State Bar compliant (CRPC 7.1–7.5): firm name + Glendale address in footer, "Attorney Advertising" disclaimer, no guarantee language, testimonial/case-result disclaimers in proximity.
3. No fake addresses, no virtual office GBP listings.
4. No find-and-replace city pages. Each city × practice page requires unique `local_angle_md` to publish.
5. Lead form does not accept medical records or PHI. Plain text accident description only.

**Design direction**: Fresh, modern, professional. shadcn/ui + Tailwind. Trustworthy + premium — a law firm a bilingual Armenian-American business owner in Glendale would hire.

### 4. Firm constants

All firm references must use `src/lib/constants.ts`. Never hardcode.

### 5. Database schema

Migrations live in `supabase/migrations/`. RLS enabled on every table. Public-read for published rows; admin-only otherwise. Public lead inserts go through the API route using the service-role key.

Tables: `counties`, `cities`, `practice_areas`, `location_pages`, `blog_posts`, `testimonials`, `case_results`, `leads`, `lead_notes`, `audit_log`, `admin_profiles`. (Full DDL in §5 of the original handoff prompt — replicate it into `0001_init.sql` exactly.)

### 6. Routing & rendering rules

- `generateStaticParams` only returns rows with `is_published = true`
- `dynamicParams = true`, `revalidate = 86400`
- Unpublished rows → `notFound()`, never auto-generated filler
- Every page implements `generateMetadata` with canonical URL

### 7. SEO requirements per page type

Every page: self-canonical, OG/Twitter, breadcrumb JSON-LD, page-appropriate schema, footer w/ firm info + 4 disclaimers, "Attorney Advertising" label on landing pages.

Schema builders live in `lib/seo/schema.ts`. Sitemap in `app/sitemap.ts`. Robots in `app/robots.ts`.

### 9. Lead form

- Lives on `/contact/`; compact embed on hero, every city page, every practice page.
- TCPA consent checkbox unchecked by default with the verbatim text from §9.1.
- Cloudflare Turnstile required server-side.
- Validation in `lib/validation/lead.ts` (Zod). Phone normalized to E.164 US.
- POST `/api/leads/route.ts`: parse → validate → verify Turnstile → capture metadata → insert via service-role client → email notify → SMS stub → audit log → 200.
- Rate limit by IP: 5/hour. Spam heuristics route to `status='spam'` without notify.
- **NO file uploads.** Plain text description only.

### 10. Admin

- `/admin/*` gated by `requireAdmin()` (server-side) + Supabase email + password auth. Invite and password-reset links are `token_hash` links generated server-side and sent through Resend (migration 0034 retired the device-code second factor). Routes: `/login`, `/forgot-password`, `/reset-password`, `/onboarding` (invite set-up). Pending invitees show on `/admin/settings` with resend / copy-link.
- Initial setup: `pnpm bootstrap-owner --email … --name …` creates the first owner and prints a one-time link (needs migration 0035).
- Dashboard, leads (list + detail + kanban), content (counties, cities, location_pages, practice_areas, blog, testimonials, case_results), simple analytics from Postgres, settings.

### 11. Design system

Tokens in `src/app/globals.css`. Brand = navy `#2b46d8` primary, gold `#c9a35a` accent (hover/dividers only). Inter for body, Fraunces for display. Generous whitespace; max content width 1200px landings, 720px long-form. No carousels.

### 12. Performance & accessibility

- Lighthouse mobile ≥ 90 perf / ≥ 95 a11y / ≥ 95 best-practices / 100 SEO
- All images via `next/image` with width/height/alt
- Self-host fonts via `next/font`
- Skip-to-content link, ARIA labels, keyboard accessible, AA contrast minimum

### 13. Security

- Service-role Supabase client only in API routes / server actions, never imported by client components
- Rate limit `/api/leads`
- Validate Turnstile server-side on every lead submission
- No PII in logs

### 16. Definition of done (per group)

- [ ] All routes render without errors
- [ ] All pages have correct title, meta description, canonical, OG image
- [ ] All pages have appropriate JSON-LD validated by Google Rich Results Test
- [ ] Lighthouse mobile scores meet targets
- [ ] No console errors; `pnpm tsc --noEmit` clean; `pnpm lint` clean
- [ ] Forms keyboard-navigable and screen-reader friendly
- [ ] All firm references use `FIRM` constants
- [ ] All disclaimers present per CRPC 7.1
- [ ] Mobile layout correct at 375px and 768px

### 17. Hard rules

1. No find-and-replace city pages. Each requires `local_angle_md` to publish.
2. No second domain, subdomain, or multi-tenant logic.
3. No file uploads on the public lead form.
4. No hardcoded firm contact info outside `lib/constants.ts`.
5. No Google reCAPTCHA. Cloudflare Turnstile only.
6. No invented case results, testimonials, or attorney credentials. Use `// TODO(human):` and an empty state.
7. No AI-generated content on public pages without `// TODO(human): attorney review required`.
8. No Vercel Hobby in production.
9. No GBP API integrations.
10. No ecommerce, payments, or client portal.

### 18. Open questions (don't block; leave TODOs)

- Confirm attorney languages (assumed English/Armenian/Russian)
- Confirm year firm was founded
- Real headshot of attorney
- Bar admission date and law school
- Avvo/Justia/LinkedIn URLs for `sameAs`
- Existing blog content for migration
- Existing case results to seed `case_results`
- Spanish intake support?
- 10DLC brand registration plan (impacts SMS go-live)
- Privacy / disclaimer copy needs attorney review before publish
