/**
 * The per-enquiry Reply-To address (docs/lead-replies.md, "Inbox").
 *
 *   reply+<key><signature>@inbox.mmg-lawfirm.com
 *
 * key        16 characters, 80 random bits, made once per enquiry and kept in lead_reply_keys.
 *            It is not the lead id and cannot be turned into it without the database.
 * signature  16 characters, the first 80 bits of HMAC-SHA256(LEAD_INBOX_SECRET, key). A made-up
 *            or altered address fails here, before any database read.
 *
 * The "reply+" form is a sub-address: Cloudflare Email Routing allows a catch-all rule on the
 * apex domain only, so the subdomain has one literal rule, reply@, and sub-addressing sends
 * every reply+... address to it. Both parts are lower-case base32 (a to z, 2 to 7), because mail
 * systems may lower-case a local part.
 */
import { first, run, type Db } from "./store";

export const REPLY_LOCAL = "reply";
const KEY_CHARS = 16;
const SIG_CHARS = 16;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const TOKEN = new RegExp(`^[a-z2-7]{${KEY_CHARS + SIG_CHARS}}$`);

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function newReplyKey(): string {
  return base32(crypto.getRandomValues(new Uint8Array(10))).slice(0, KEY_CHARS);
}

export async function signReplyKey(secret: string, key: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`mmg-reply-to:v1:${key}`));
  return base32(new Uint8Array(mac).slice(0, 10)).slice(0, SIG_CHARS);
}

export async function replyAddress(secret: string, key: string, domain: string): Promise<string> {
  return `${REPLY_LOCAL}+${key}${await signReplyKey(secret, key)}@${domain}`;
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type AddressCheck =
  | { ok: true; key: string }
  | { ok: false; reason: "not-inbox-address" | "bad-signature" };

/** Reads a recipient address. ok only for this site's inbox domain, the reply+ form and a true signature. */
export async function checkReplyAddress(
  secret: string,
  address: string,
  domain: string,
): Promise<AddressCheck> {
  const clean = address.trim().toLowerCase();
  const at = clean.lastIndexOf("@");
  if (at < 1 || clean.slice(at + 1) !== domain.toLowerCase())
    return { ok: false, reason: "not-inbox-address" };
  const local = clean.slice(0, at);
  if (!local.startsWith(`${REPLY_LOCAL}+`)) return { ok: false, reason: "not-inbox-address" };
  const token = local.slice(REPLY_LOCAL.length + 1);
  if (!TOKEN.test(token)) return { ok: false, reason: "bad-signature" };
  const key = token.slice(0, KEY_CHARS);
  const sig = token.slice(KEY_CHARS);
  return sameText(sig, await signReplyKey(secret, key))
    ? { ok: true, key }
    : { ok: false, reason: "bad-signature" };
}

/** The enquiry's Reply-To address, making its key the first time. */
export async function replyAddressForLead(
  db: Db,
  secret: string,
  leadId: string,
  domain: string,
): Promise<string> {
  await run(
    db,
    "INSERT OR IGNORE INTO lead_reply_keys (reply_key, lead_id) VALUES (?, ?)",
    newReplyKey(),
    leadId,
  );
  const row = await first<{ reply_key: string }>(
    db,
    "SELECT reply_key FROM lead_reply_keys WHERE lead_id = ?",
    leadId,
  );
  if (!row) throw new Error("reply key not stored");
  return replyAddress(secret, row.reply_key, domain);
}

export async function leadForReplyKey(db: Db, key: string): Promise<string | null> {
  const row = await first<{ lead_id: string }>(
    db,
    "SELECT lead_id FROM lead_reply_keys WHERE reply_key = ?",
    key,
  );
  return row?.lead_id ?? null;
}
