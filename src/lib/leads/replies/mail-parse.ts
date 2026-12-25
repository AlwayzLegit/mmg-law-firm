/**
 * Two small readers for a raw email, used by the mail Worker (cloudflare/mail-in) before it
 * hands a message to the site. Kept here, with no imports, so they are unit tested with the
 * rest of the inbox and bundled into the Worker by a relative import.
 */

/** The header block of a raw message: everything before the first empty line. */
export function headerBlock(raw: string): string {
  const text = raw.replace(/\r\n?/g, "\n");
  const end = text.indexOf("\n\n");
  return end < 0 ? text : text.slice(0, end);
}

/**
 * The value of the FIRST header field with this name, unfolded to one line, or null.
 *
 * It matters that it is the first: a receiving server prepends its own fields, so Cloudflare's
 * Authentication-Results is the topmost one. A sender can put a forged field of the same name
 * in the message, but only below it. Joined header values (Headers.get) lose that order.
 */
export function firstHeaderField(raw: string, name: string): string | null {
  const wanted = name.toLowerCase();
  const lines = headerBlock(raw).split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[ \t]/.test(line)) continue; // a continuation of an earlier field
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== wanted) continue;
    let value = line.slice(colon + 1);
    for (let j = i + 1; j < lines.length && /^[ \t]/.test(lines[j]); j += 1) {
      value += ` ${lines[j].trim()}`;
    }
    return value.replace(/\s+/g, " ").trim();
  }
  return null;
}

/** A plain-text reading of an HTML-only message: tags out, breaks kept, entities for the common five. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
