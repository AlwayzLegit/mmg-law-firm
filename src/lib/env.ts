import { z } from "zod";

const isProd = process.env.NODE_ENV === "production";

const ServerEnvSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  NEXT_PUBLIC_SITE_URL: z.string().url().default("http://localhost:3000"),
  NEXT_PUBLIC_SUPABASE_URL: z.string().url().or(z.literal("")).default(""),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().default(""),
  SUPABASE_SERVICE_ROLE_KEY: z.string().default(""),

  RESEND_API_KEY: z.string().default(""),
  RESEND_FROM_EMAIL: z.string().email().or(z.literal("")).default(""),
  LEAD_NOTIFY_EMAIL: z.string().email().or(z.literal("")).default(""),
  // Where content-agent run reports / questions are emailed. Falls back to
  // LEAD_NOTIFY_EMAIL when unset.
  CONTENT_NOTIFY_EMAIL: z.string().email().or(z.literal("")).default(""),
  // Svix signing secret for the Resend webhook (delivery/open/bounce events).
  // Format "whsec_<base64>". When unset, /api/resend/webhook returns 200 but
  // never updates state (can't verify authenticity).
  RESEND_WEBHOOK_SECRET: z.string().default(""),

  TWILIO_ACCOUNT_SID: z.string().default(""),
  TWILIO_AUTH_TOKEN: z.string().default(""),
  TWILIO_FROM_NUMBER: z.string().default(""),

  NEXT_PUBLIC_TURNSTILE_SITE_KEY: z.string().default(""),
  TURNSTILE_SECRET_KEY: z.string().default(""),

  NEXT_PUBLIC_GA_ID: z.string().default(""),

  // Google Search Console verification token. Get from GSC →
  // Add property → URL prefix → "HTML tag" method → copy the value of
  // content="…" (just the token, NOT the full meta tag). When set, the meta
  // tag is emitted in <head> sitewide and GSC's verification check passes.
  NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: z.string().default(""),

  // Sentry — error tracking. Public DSN is fine to expose; the auth token
  // is used at build time only by the Next.js plugin to upload source maps.
  NEXT_PUBLIC_SENTRY_DSN: z.string().url().or(z.literal("")).default(""),
  SENTRY_AUTH_TOKEN: z.string().default(""),
  SENTRY_ORG: z.string().default(""),
  SENTRY_PROJECT: z.string().default(""),

  // PostHog — product analytics. Public project API key plus host (use
  // https://us.i.posthog.com unless the project lives on the EU cloud).
  NEXT_PUBLIC_POSTHOG_KEY: z.string().default(""),
  NEXT_PUBLIC_POSTHOG_HOST: z
    .string()
    .url()
    .or(z.literal(""))
    .default("https://us.i.posthog.com"),

  // Server-side PostHog query access for the admin dashboard's website
  // traffic panel. The personal API key is secret (scoped to "query:read");
  // the numeric project id identifies which project to read. When either is
  // unset the dashboard shows a "connect analytics" empty state.
  POSTHOG_PERSONAL_API_KEY: z.string().default(""),
  POSTHOG_PROJECT_ID: z.string().default(""),

  REVALIDATE_SECRET: z.string().default(""),

  // Admin API bearer token for programmatic access (e.g. posting blogs from
  // an external tool). Secret. When unset, /api/admin/* returns 503.
  ADMIN_API_KEY: z.string().default(""),

  // Shared secret for the /api/cron/* routes (see src/lib/cron). Every
  // scheduler — Vercel Cron today, a Cloudflare Worker scheduled() handler
  // later — sends it as "Authorization: Bearer <CRON_SECRET>". When unset the
  // routes return 503 so nothing runs anonymously.
  CRON_SECRET: z.string().default(""),

  // Password for the Google Ads lead feed (/api/ads/conversions.csv, see
  // src/lib/ads). Google Ads sends it over HTTP Basic with the user name
  // "google-ads". At least 24 characters. When unset the feed answers 503 and
  // reads nothing, so nothing is reported to Google Ads.
  ADS_FEED_PASSWORD: z.string().default(""),

  // Safety valve for the strict Content-Security-Policy emitted by proxy.ts.
  // Set to "1" to send it as Content-Security-Policy-Report-Only (browsers
  // report violations but never block) — an instant, code-free rollback if a
  // legitimate script ever gets blocked in production.
  CSP_REPORT_ONLY: z.string().default(""),
  // "1" publishes the localized pages (/hy, /ru): indexable, in the sitemap,
  // linked from the language switcher. Unset they render noindex for review.
  NEXT_PUBLIC_LOCALE_PAGES_LIVE: z.string().default(""),
});

const REQUIRED_IN_PROD: ReadonlyArray<keyof z.infer<typeof ServerEnvSchema>> = [
  "NEXT_PUBLIC_SITE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "LEAD_NOTIFY_EMAIL",
  "NEXT_PUBLIC_TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "REVALIDATE_SECRET",
];

function loadEnv() {
  const parsed = ServerEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const flat = parsed.error.flatten().fieldErrors;
    const msg = `Invalid environment configuration: ${JSON.stringify(flat, null, 2)}`;
    // Don't hard-throw in production — a typo in a single env value (e.g.
    // pasting `us.i.posthog.com` into NEXT_PUBLIC_POSTHOG_HOST without the
    // scheme, or a stray newline in RESEND_FROM_EMAIL) would otherwise crash
    // the entire build. Surface the bad fields loudly and fall back to
    // defaults so the rest of the site still ships; affected call sites still
    // throw at point of use when their specific var is unusable.
    console.error(`[env] ${msg}`);
    if (isProd) {
      console.error(
        `[env] Above values were ignored for this build. Fix them in Vercel and redeploy.`,
      );
    }
    return ServerEnvSchema.parse({});
  }

  const missing = REQUIRED_IN_PROD.filter((k) => !parsed.data[k]);
  if (missing.length > 0) {
    const note = `[env] Missing env vars: ${missing.join(", ")}`;
    // Production behavior is intentionally non-fatal: the data layer falls
    // back to in-code seeds when Supabase isn't configured, and the lead
    // form / admin / Resend / Turnstile call sites all degrade gracefully.
    // This means an env-var oversight surfaces as missing functionality
    // rather than a hard 500 — which matters most during initial deploy
    // when env vars are still being filled in. Each call site that needs
    // a specific var still throws at the point of use with a clear error.
    console.warn(
      `${note} (using fallbacks; set in Vercel for full functionality)`,
    );
  }

  return parsed.data;
}

export const env = loadEnv();
export type Env = z.infer<typeof ServerEnvSchema>;
