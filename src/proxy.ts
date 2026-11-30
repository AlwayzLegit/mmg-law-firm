import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";

import { SITE } from "@/lib/constants";
import { env } from "@/lib/env";
import { isPrivateAnalyticsPath } from "@/lib/analytics/private-routes";
import { authProvider } from "@/lib/auth/provider";
import { apexRedirect, httpsRedirect, isNonCanonicalHost } from "@/lib/seo/host-guard";

/**
 * Next.js 16 renamed `middleware.ts` to `proxy.ts` and pinned it to the
 * Node runtime. This file refreshes the Supabase session cookie on every
 * request and gates `/admin/*` routes to authenticated users with an
 * `admin_profiles` row.
 *
 * The runtime is Node only — `edge` is not supported in `proxy`.
 */
export const config = {
  matcher: [
    "/((?!api|media/|_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|llms.txt).*)",
  ],
};

/**
 * The /admin gate and the /login bounce for the Better Auth provider. The
 * session cookie is signed and trusted for a few minutes without a database
 * read (src/lib/auth/better.ts); requireAdmin() checks the database on every
 * admin render, so a revoked session ends there at the latest. A failure to
 * read the session closes the gate for /admin.
 */
async function betterAuthGate(request: NextRequest, response: NextResponse): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  const isAdminPath = pathname.startsWith("/admin");
  if (!isAdminPath && pathname !== "/login") return response;

  let userId: string | null = null;
  try {
    const { getSessionUserFromHeaders } = await import("@/lib/auth/session");
    // /login checks the database: a cached cookie of a revoked session must not
    // bounce to /admin, where requireAdmin() would send it back (a redirect loop).
    userId = (await getSessionUserFromHeaders(request.headers, { fresh: pathname === "/login" }))?.id ?? null;
  } catch {
    userId = null;
  }

  if (isAdminPath && !userId) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }

  // A signed-in admin does not need the sign-in page. Check admin_profiles so
  // a session whose profile was removed cannot bounce /admin <-> /login.
  if (pathname === "/login" && userId) {
    const { getServiceSupabase } = await import("@/lib/supabase/admin");
    const { data: adminRow } = await getServiceSupabase()
      .from("admin_profiles")
      .select("user_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (adminRow) {
      const url = request.nextUrl.clone();
      url.pathname = "/admin";
      url.searchParams.delete("next");
      return NextResponse.redirect(url);
    }
  }
  return response;
}

/**
 * Build the Content-Security-Policy for HTML responses.
 *
 * IMPORTANT: this is an allowlist policy with `'unsafe-inline'` for scripts —
 * NOT a nonce/strict-dynamic policy. A nonce-based strict CSP is fundamentally
 * incompatible with this site's statically-generated / ISR pages: Next can
 * only stamp a per-request nonce onto *dynamically* rendered HTML, so the
 * prerendered marketing pages (homepage, practice areas, locations …) would
 * serve inline hydration scripts with no nonce and the browser would block
 * them — rendering the page non-interactive. Allowing inline scripts keeps
 * those static pages working while still constraining *where* scripts, frames,
 * and connections may come from. (Verified in prod: nonces only landed on the
 * dynamic /login route, never on the static homepage.)
 *
 * Trade-off: `'unsafe-inline'` weakens XSS protection vs. a nonce policy, but
 * everything else (object-src, base-uri, frame-ancestors, connect/frame
 * allowlists) still applies, and it's a real improvement over no script CSP.
 */
function buildCsp(): string {
  return [
    `default-src 'self'`,
    `base-uri 'self'`,
    `object-src 'none'`,
    `frame-ancestors 'none'`,
    `form-action 'self'`,
    // 'self' + inline (required for Next's static-page bootstrap) + the
    // third-party script origins we actually load.
    `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://www.googletagmanager.com https://*.google-analytics.com https://us.i.posthog.com https://us-assets.i.posthog.com https://va.vercel-scripts.com`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob: https:`,
    `font-src 'self' data:`,
    // The wildcard excludes analytics.google.com itself. Permit only the two
    // observed GA collection paths; keep advertising/DoubleClick hosts blocked.
    `connect-src 'self' https://*.supabase.co wss://*.supabase.co https://us.i.posthog.com https://us-assets.i.posthog.com https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com https://analytics.google.com/g/collect https://www.google.com/g/collect https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://vitals.vercel-insights.com`,
    // Turnstile widget + Google Maps embed render in iframes.
    `frame-src 'self' https://challenges.cloudflare.com https://www.google.com`,
    `worker-src 'self' blob:`,
    `manifest-src 'self'`,
    `upgrade-insecure-requests`,
    // Violation reporting → /api/csp-report (Sentry). report-to is the modern
    // channel (paired with the Reporting-Endpoints header set in withCsp);
    // report-uri is the legacy fallback for browsers that lack it.
    `report-uri /api/csp-report`,
    `report-to csp-endpoint`,
  ].join("; ");
}

const HOME_HERO_PRELOAD =
  "</v3/backgrounds/homepage-law-library-background.webp>; rel=preload; as=image; fetchpriority=high";

/** A top-level page load, not a fetch() such as a Next router prefetch. */
function isDocumentRequest(request: NextRequest): boolean {
  const dest = request.headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return request.headers.get("accept")?.includes("text/html") ?? false;
}

type RedirectRule = { destination: string; permanent: boolean };

// Per-instance cache of admin-managed redirects so we hit the DB at most
// once per TTL window rather than on every request.
let redirectCache: { map: Map<string, RedirectRule>; expires: number } | null =
  null;
const REDIRECT_TTL_MS = 60_000;

async function getRedirects(): Promise<Map<string, RedirectRule>> {
  if (redirectCache && redirectCache.expires > Date.now()) {
    return redirectCache.map;
  }
  const map = new Map<string, RedirectRule>();
  try {
    const res = await fetch(
      `${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/redirects?select=source_path,destination,permanent`,
      {
        headers: {
          apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
          authorization: `Bearer ${env.NEXT_PUBLIC_SUPABASE_ANON_KEY}`,
        },
        cache: "no-store",
      },
    );
    if (res.ok) {
      const rows = (await res.json()) as Array<{
        source_path: string;
        destination: string;
        permanent: boolean;
      }>;
      for (const r of rows) {
        map.set(r.source_path, {
          destination: r.destination,
          permanent: r.permanent,
        });
      }
    }
  } catch {
    // Redirects are best-effort — never block a request on this lookup.
  }
  redirectCache = { map, expires: Date.now() + REDIRECT_TTL_MS };
  return map;
}

export async function proxy(request: NextRequest) {
  const csp = buildCsp();
  const requestHost =
    request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const cspHeader = env.CSP_REPORT_ONLY
    ? "content-security-policy-report-only"
    : "content-security-policy";

  /** Attach the CSP (+ reporting endpoint) to a response before returning it. */
  function withCsp(res: NextResponse): NextResponse {
    res.headers.set(cspHeader, csp);
    // Modern reporting channel for the `report-to csp-endpoint` directive.
    res.headers.set("reporting-endpoints", 'csp-endpoint="/api/csp-report"');
    // Home hero (its LCP) as a Link header, not a <link>/preload() in the
    // page: those also fire when Next *prefetches* "/", and every page links
    // home, so every page was fetching this image at high priority. Chrome
    // also honors a Link header on the prefetch response itself, so send it
    // only for document loads. Not `rsc`: Next strips the RSC headers before
    // the proxy runs, so fetch metadata is the only reliable signal.
    if (request.nextUrl.pathname === "/" && isDocumentRequest(request)) {
      res.headers.set("link", HOME_HERO_PRELOAD);
    }
    // Private URLs can include searches or auth state. Do not pass them to
    // public-page analytics (or external destinations) as document.referrer.
    if (isPrivateAnalyticsPath(request.nextUrl.pathname)) {
      res.headers.set("referrer-policy", "no-referrer");
    }
    // Staging, workers.dev and preview hosts must not be indexed.
    if (isNonCanonicalHost(requestHost, SITE.productionUrl)) {
      res.headers.set("x-robots-tag", "noindex, nofollow");
    }
    return res;
  }

  let response = NextResponse.next({
    request: { headers: request.headers },
  });

  const { pathname } = request.nextUrl;

  // Bare domain → www (Vercel does this at the edge; on Cloudflare the app
  // has to). Runs before anything else so cookies and redirects key off www.
  const toWww = apexRedirect(requestHost, request.url, SITE.productionUrl);
  if (toWww) return withCsp(NextResponse.redirect(toWww, 308));
  const toHttps = httpsRedirect(
    requestHost,
    request.headers.get("x-forwarded-proto"),
    request.url,
    request.headers.get("cf-visitor"),
  );
  if (toHttps) return withCsp(NextResponse.redirect(toHttps, 308));

  // Admin-managed redirects run first (cheapest path, cached). Skip the
  // admin app and login so an errant rule can't lock anyone out.
  if (
    env.NEXT_PUBLIC_SUPABASE_URL &&
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY &&
    !pathname.startsWith("/admin") &&
    !pathname.startsWith("/login")
  ) {
    const rule = (await getRedirects()).get(pathname);
    if (rule) {
      const dest = /^https?:\/\//.test(rule.destination)
        ? rule.destination
        : new URL(rule.destination, request.url).toString();
      return withCsp(NextResponse.redirect(dest, rule.permanent ? 308 : 307));
    }
  }

  // Better Auth on D1 (OPS-365, AUTH_PROVIDER=better-auth): no Supabase session
  // to refresh. The gate below reads the signed session cookie.
  if (authProvider() === "better-auth") {
    return withCsp(await betterAuthGate(request, response));
  }

  // If Supabase isn't configured (typical in local dev without secrets),
  // fall through without attempting the session refresh.
  if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    if (request.nextUrl.pathname.startsWith("/admin")) {
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      url.searchParams.set("next", request.nextUrl.pathname);
      return withCsp(NextResponse.redirect(url));
    }
    return withCsp(response);
  }

  const supabase = createServerClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(values) {
          for (const { name, value } of values) {
            request.cookies.set(name, value);
          }
          response = NextResponse.next({
            request: { headers: request.headers },
          });
          for (const { name, value, options } of values) {
            response.cookies.set(name, value, options);
          }
        },
      },
    },
  );

  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Admin gate: require an authenticated user. The deeper `requireAdmin()`
  // helper additionally checks `admin_profiles` server-side.
  if (request.nextUrl.pathname.startsWith("/admin") && !user) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", request.nextUrl.pathname);
    return withCsp(NextResponse.redirect(url));
  }

  // Redirect already-signed-in admins away from /login. We verify
  // admin_profiles here so a non-admin Supabase user doesn't get sent into
  // an /admin → /login bounce loop.
  if (request.nextUrl.pathname === "/login" && user) {
    const { data: adminRow } = await supabase
      .from("admin_profiles")
      .select("user_id")
      .eq("user_id", user.id)
      .maybeSingle();
    if (adminRow) {
      const url = request.nextUrl.clone();
      url.pathname = "/admin";
      url.searchParams.delete("next");
      return withCsp(NextResponse.redirect(url));
    }
  }

  return withCsp(response);
}
