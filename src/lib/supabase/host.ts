/**
 * The host name of this site's own Supabase project, from
 * NEXT_PUBLIC_SUPABASE_URL, or null when it is not set or not an https URL
 * (audit MMG-L7).
 *
 * The image optimizer and the CSP used to allow *.supabase.co, so
 * /_next/image would fetch and resize public files from any Supabase project
 * on the firm's quota. They now name this project only. With no Supabase URL
 * (D1 and R2 media, after the move) nothing Supabase is allowed at all: media
 * is then served from the site's own /media/ path (src/lib/media.ts).
 *
 * No import: next.config.ts loads this file too.
 */
export function supabaseHost(
  url: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL,
): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname ? u.hostname : null;
  } catch {
    return null;
  }
}
