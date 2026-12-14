import { SITE } from "@/lib/constants";

function origin(url: string | undefined): string {
  return (url ?? "").trim().toLowerCase().replace(/\/+$/, "");
}

/**
 * The design system preview pages exist on staging only (OPS-641). They are
 * hidden when the site URL is the production one, and also when no site URL
 * is set in a production build, so a missing variable can never show them.
 * Local development (`next dev`, tests) shows them.
 */
export function designPreviewHidden(
  siteUrl: string | undefined = process.env.NEXT_PUBLIC_SITE_URL,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean {
  const here = origin(siteUrl);
  if (here === origin(SITE.productionUrl)) return true;
  if (here === "" && nodeEnv === "production") return true;
  return false;
}
