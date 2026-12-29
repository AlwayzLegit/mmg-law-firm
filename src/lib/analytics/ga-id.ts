/**
 * The site's Google Analytics id, or "" when this build has none (staging).
 *
 * Written out as `process.env.NEXT_PUBLIC_GA_ID` on purpose: Next replaces
 * that exact text with the value at build time, in server code too. The deploy
 * gives the id to the build only, never to the running Worker. Read any other
 * way (through the parsed `env` object, or by a computed name) it is empty
 * whenever the Worker renders a page again, and that page then loads no
 * Analytics: every page with a `revalidate` lost it within a day of a deploy.
 */
export function gaMeasurementId(): string {
  return (process.env.NEXT_PUBLIC_GA_ID ?? "").trim();
}
