/**
 * The inbox, inbound side (docs/lead-replies.md, "Inbox"). The mail Worker (cloudflare/mail-in)
 * parses a message and hands the parts here. A message reaches an enquiry's thread only when
 * ALL of these hold:
 *
 *   1. the recipient is a reply+ address of this site with a true signature,
 *   2. its key belongs to an enquiry,
 *   3. the From address is that enquiry's own email address,
 *   4. Cloudflare's own check of the sender says DMARC passed.
 *
 * Anything else goes to the holding list (lead_mail_held) with the reason, never onto an
 * enquiry. A person can attach a held message by hand when its address was valid.
 *
 * On the thread: the quoted earlier mail is cut off, the text is stored as an inbound
 * lead_messages row, the enquiry is marked unread and the desk gets one phone alert with no
 * name and no text. Attachments are never kept, only their count is noted (the lead form takes
 * no documents either; a law firm's inbox must not collect medical records by accident).
 *
 * Never throws. Pure logic with injected dependencies, tested on the real schema.
 */
import { checkReplyAddress, leadForReplyKey } from "./reply-address";
import { auditRow, first, run, type Db } from "./store";

export const MAX_BODY_CHARS = 10_000;
const MAX_SUBJECT_CHARS = 300;

export type InboundMail = {
  /** The envelope recipient. */
  to: string;
  /** The From header's address. */
  from: string;
  subject?: string | null;
  text?: string | null;
  messageId?: string | null;
  /** The FIRST Authentication-Results field of the raw message, whole, or null. */
  authResults?: string | null;
  attachmentCount?: number;
};

export type HeldReason =
  | "not-inbox-address"
  | "bad-signature"
  | "unknown-key"
  | "sender-mismatch"
  | "sender-unverified";

export const HELD_REASON_LABELS: Record<HeldReason, string> = {
  "not-inbox-address": "Sent to an address that is not an enquiry's reply address",
  "bad-signature": "The reply address was altered or made up",
  "unknown-key": "The reply address belongs to no enquiry",
  "sender-mismatch": "Sent from an address that is not the enquirer's",
  "sender-unverified": "The sender could not be verified (possible spoofing)",
};

export type InboundOutcome =
  | { outcome: "thread"; leadId: string }
  | { outcome: "held"; reason: HeldReason }
  | { outcome: "duplicate" }
  | { outcome: "error" };

/**
 * Cuts the quoted earlier mail from a reply, so the thread shows only what the person wrote
 * now. It stops at the first quote marker: an "On ... wrote:" line (it may wrap over two
 * lines), a line of ">" quotes, the Outlook "From: ... Sent: ..." block, an "Original Message"
 * rule, or a forwarded-message rule. A reply that is only a quote keeps its first lines, so an
 * empty message is never stored.
 */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let cut = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const next = (lines[i + 1] ?? "").trim();
    const wrote = /^(on\b.{0,200}\bwrote|el\b.{0,200}\bescribi[oó]|le\b.{0,200}\ba [ée]crit)\s*:?\s*$/i;
    if (wrote.test(line) || (/^on\b/i.test(line) && wrote.test(`${line} ${next}`))) {
      cut = i;
      break;
    }
    if (/^-{2,}\s*(original message|forwarded message)\s*-{2,}$/i.test(line)) {
      cut = i;
      break;
    }
    if (/^_{10,}$/.test(line) && /^from:\s/i.test(next)) {
      cut = i;
      break;
    }
    if (/^from:\s.+/i.test(line) && /^(sent|date|to|subject):\s/i.test(next)) {
      cut = i;
      break;
    }
    if (line.startsWith(">")) {
      // A quote block that runs to the end of the mail (blank lines allowed inside it).
      const rest = lines.slice(i).filter((l) => l.trim() !== "");
      if (rest.every((l) => l.trim().startsWith(">"))) {
        cut = i;
        break;
      }
    }
  }
  const kept = lines.slice(0, cut).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (kept) return kept;
  return lines
    .map((l) => l.replace(/^\s*(>\s?)+/, ""))
    .join("\n")
    .trim()
    .slice(0, 500);
}

/**
 * Cloudflare's verdict on the sender, from the first Authentication-Results field only
 * (Cloudflare prepends its own; a later field may be the sender's forgery). "pass" needs the
 * field to be Cloudflare's (authserv-id mx.cloudflare.net) and to say dmarc=pass, which ties
 * the authenticated domain to the From address. Everything else is "unverified".
 */
export function senderVerdict(authResults: string | null | undefined): "pass" | "unverified" {
  const field = (authResults ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!field) return "unverified";
  const semi = field.indexOf(";");
  if (semi < 0) return "unverified";
  // The authserv-id may carry a version number after it ("mx.cloudflare.net 1").
  const serv = field.slice(0, semi).trim().split(" ")[0];
  if (serv !== "mx.cloudflare.net") return "unverified";
  const results = field.slice(semi + 1).split(";").map((p) => p.trim());
  const dmarc = results.find((p) => p.startsWith("dmarc="));
  return dmarc && /^dmarc=pass\b/.test(dmarc) ? "pass" : "unverified";
}

const cleanAddress = (a: string) => a.trim().toLowerCase().slice(0, 320);

function cleanMessageId(id: string | null | undefined): string | null {
  const v = (id ?? "").trim().replace(/^<|>$/g, "").trim().slice(0, 200);
  return v || null;
}

export type InboundDeps = {
  db: Db;
  /** The signing key, or null when the Worker has none: then every message is held. */
  secret: string | null;
  /** This site's inbox domain. */
  domain: string;
  /** One phone alert for the desk. Its failure never changes the outcome. */
  notify(leadId: string): Promise<unknown>;
};

async function hold(
  db: Db,
  mail: InboundMail,
  reason: HeldReason,
  leadId: string | null,
  messageId: string | null,
  body: string,
  now: Date,
): Promise<InboundOutcome> {
  const changed = await run(
    db,
    `INSERT OR IGNORE INTO lead_mail_held (message_id, reason, lead_id, from_address, to_address, subject, body, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    messageId,
    reason,
    leadId,
    cleanAddress(mail.from),
    cleanAddress(mail.to),
    mail.subject ? mail.subject.slice(0, MAX_SUBJECT_CHARS) : null,
    body,
    now.toISOString(),
  );
  if (changed === 0) return { outcome: "duplicate" };
  await auditRow(db, {
    entity: "lead_mail_held",
    entityId: leadId,
    action: "reply_held",
    diff: { reason },
  });
  return { outcome: "held", reason };
}

export async function receiveMailWith(
  deps: InboundDeps,
  mail: InboundMail,
  now: Date = new Date(),
): Promise<InboundOutcome> {
  try {
    const { db } = deps;
    const messageId = cleanMessageId(mail.messageId);
    const from = cleanAddress(mail.from);

    if (messageId) {
      const seen = await first(
        db,
        "SELECT id FROM lead_messages WHERE provider_id = ? AND direction = 'inbound' AND channel = 'email' LIMIT 1",
        messageId,
      );
      if (seen) return { outcome: "duplicate" };
    }

    const attachments = Math.max(0, Math.floor(mail.attachmentCount ?? 0));
    const note =
      attachments > 0
        ? `\n\n[${attachments} attachment${attachments === 1 ? "" : "s"} not kept. Ask the sender for ${attachments === 1 ? "it" : "them"} another way.]`
        : "";
    const full = (mail.text ?? "").slice(0, 50_000);
    const body = (stripQuoted(full) || "(no text)").slice(0, MAX_BODY_CHARS) + note;

    if (!deps.secret) return hold(db, mail, "bad-signature", null, messageId, body, now);
    const address = await checkReplyAddress(deps.secret, mail.to, deps.domain);
    if (!address.ok) return hold(db, mail, address.reason, null, messageId, body, now);

    const keyLead = await leadForReplyKey(db, address.key);
    if (!keyLead) return hold(db, mail, "unknown-key", null, messageId, body, now);

    const lead = await first<{ id: string; email: string | null; merged_into: string | null }>(
      db,
      "SELECT id, email, merged_into FROM leads WHERE id = ?",
      keyLead,
    );
    if (!lead) return hold(db, mail, "unknown-key", null, messageId, body, now);
    // A merged enquiry's replies belong on the enquiry it was merged into.
    const leadId = lead.merged_into ?? lead.id;

    if (!lead.email || cleanAddress(lead.email) !== from)
      return hold(db, mail, "sender-mismatch", leadId, messageId, body, now);
    if (senderVerdict(mail.authResults) !== "pass")
      return hold(db, mail, "sender-unverified", leadId, messageId, body, now);

    await putOnThread(db, {
      leadId,
      subject: mail.subject ?? null,
      body,
      messageId,
      now,
    });
    await auditRow(db, {
      entity: "leads",
      entityId: leadId,
      action: "reply_received",
      diff: { channel: "email", attachments },
    });
    try {
      await deps.notify(leadId);
    } catch {
      // the alert is a courtesy; the message is stored
    }
    return { outcome: "thread", leadId };
  } catch {
    console.warn("[lead-replies] inbound mail not stored");
    return { outcome: "error" };
  }
}

/** One inbound row on the thread and one more unread on the enquiry. */
export async function putOnThread(
  db: Db,
  m: { leadId: string; subject: string | null; body: string; messageId: string | null; now: Date },
): Promise<void> {
  const at = m.now.toISOString();
  await run(
    db,
    `INSERT INTO lead_messages (lead_id, channel, direction, subject, body, status, provider_id, created_at)
     VALUES (?, 'email', 'inbound', ?, ?, 'received', ?, ?)`,
    m.leadId,
    m.subject ? m.subject.slice(0, MAX_SUBJECT_CHARS) : null,
    m.body,
    m.messageId,
    at,
  );
  await run(
    db,
    `INSERT INTO lead_inbox_state (lead_id, unread, last_inbound_at) VALUES (?, 1, ?)
     ON CONFLICT (lead_id) DO UPDATE SET unread = unread + 1, last_inbound_at = excluded.last_inbound_at`,
    m.leadId,
    at,
  );
}

/** Opening an enquiry reads its replies. True when something was unread. */
export async function markRead(db: Db, leadId: string, userId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const changed = await run(
      db,
      "UPDATE lead_inbox_state SET unread = 0, read_at = ?, read_by = ? WHERE lead_id = ? AND unread > 0",
      now.toISOString(),
      userId,
      leadId,
    );
    return changed > 0;
  } catch {
    return false;
  }
}

export type HeldMail = {
  id: string;
  reason: HeldReason;
  leadId: string | null;
  from: string;
  to: string;
  subject: string | null;
  body: string;
  receivedAt: string;
};

export async function listHeld(db: Db, limit = 50): Promise<HeldMail[]> {
  const found = await rowsHeld(db, limit);
  return found.map((r) => ({
    id: r.id,
    reason: r.reason,
    leadId: r.lead_id,
    from: r.from_address,
    to: r.to_address,
    subject: r.subject,
    body: r.body,
    receivedAt: r.received_at,
  }));
}

type HeldRow = {
  id: string;
  reason: HeldReason;
  lead_id: string | null;
  from_address: string;
  to_address: string;
  subject: string | null;
  body: string;
  received_at: string;
};

async function rowsHeld(db: Db, limit: number): Promise<HeldRow[]> {
  const res = await db
    .prepare(
      `SELECT id, reason, lead_id, from_address, to_address, subject, body, received_at
       FROM lead_mail_held WHERE resolved_at IS NULL ORDER BY received_at DESC LIMIT ?`,
    )
    .bind(limit)
    .all<HeldRow>();
  return res.results ?? [];
}

/**
 * A person's decision on a held message. "attach" needs a message whose address named an
 * enquiry: it goes onto that thread as an inbound message, marked as attached by hand.
 * "dismiss" only closes it. Either way the row stays, resolved, with who decided.
 *
 * An attach is one database batch: the message goes onto the thread, the enquiry is marked
 * unread and the held row is closed, or none of the three happens. So a failed attach leaves
 * the message on the holding list for another try. Each write in the batch is tied to the row
 * still being open, and the closing write is last, so two presses at once attach it once.
 */
export async function resolveHeld(
  db: Db,
  input: { id: string; action: "attach" | "dismiss"; userId: string },
  now: Date = new Date(),
): Promise<{ ok: true; leadId: string | null } | { ok: false; error: string }> {
  const row = await first<HeldRow & { message_id: string | null }>(
    db,
    `SELECT id, reason, lead_id, from_address, to_address, subject, body, received_at, message_id
     FROM lead_mail_held WHERE id = ? AND resolved_at IS NULL`,
    input.id,
  );
  if (!row) return { ok: false, error: "This message was already handled." };
  if (input.action === "attach" && !row.lead_id)
    return { ok: false, error: "This message names no enquiry, so it cannot be attached." };

  const at = now.toISOString();
  const close = db
    .prepare(
      "UPDATE lead_mail_held SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL RETURNING id",
    )
    .bind(at, input.userId, input.action === "attach" ? "attached" : "dismissed", input.id);

  let closed: { results?: unknown[] }[];
  try {
    if (input.action === "attach" && row.lead_id) {
      const open = "EXISTS (SELECT 1 FROM lead_mail_held WHERE id = ? AND resolved_at IS NULL)";
      closed = await db.batch([
        db
          .prepare(
            `INSERT INTO lead_messages (lead_id, channel, direction, subject, body, status, provider_id, created_at)
             SELECT ?, 'email', 'inbound', ?, ?, 'received', ?, ? WHERE ${open}`,
          )
          .bind(
            row.lead_id,
            row.subject ? row.subject.slice(0, MAX_SUBJECT_CHARS) : null,
            `[Attached by hand from the holding list. Sent from ${row.from_address}.]\n\n${row.body}`,
            row.message_id,
            at,
            input.id,
          ),
        db
          .prepare(
            `INSERT INTO lead_inbox_state (lead_id, unread, last_inbound_at)
             SELECT ?, 1, ? WHERE ${open}
             ON CONFLICT (lead_id) DO UPDATE SET unread = unread + 1, last_inbound_at = excluded.last_inbound_at`,
          )
          .bind(row.lead_id, at, input.id),
        close,
      ]);
    } else {
      closed = await db.batch([close]);
    }
  } catch {
    console.warn("[lead-replies] held mail not resolved");
    return {
      ok: false,
      error: "This message could not be attached. It is still on the holding list; try again.",
    };
  }
  if ((closed.at(-1)?.results ?? []).length === 0)
    return { ok: false, error: "This message was already handled." };
  await auditRow(db, {
    actorId: input.userId,
    entity: "lead_mail_held",
    entityId: row.lead_id,
    action: input.action === "attach" ? "held_reply_attached" : "held_reply_dismissed",
    diff: { reason: row.reason },
  });
  return { ok: true, leadId: input.action === "attach" ? row.lead_id : null };
}

export type InboxRow = {
  leadId: string;
  fullName: string;
  unread: number;
  lastInboundAt: string;
  lastSubject: string | null;
};

/** Enquiries with replies, unread first, newest first. */
export async function listInbox(db: Db, limit = 100): Promise<InboxRow[]> {
  const res = await db
    .prepare(
      `SELECT s.lead_id, l.full_name, s.unread, s.last_inbound_at,
              (SELECT m.subject FROM lead_messages m
                WHERE m.lead_id = s.lead_id AND m.direction = 'inbound'
                ORDER BY m.created_at DESC LIMIT 1) AS last_subject
       FROM lead_inbox_state s JOIN leads l ON l.id = s.lead_id
       WHERE s.last_inbound_at IS NOT NULL
       ORDER BY (s.unread > 0) DESC, s.last_inbound_at DESC LIMIT ?`,
    )
    .bind(limit)
    .all<{ lead_id: string; full_name: string; unread: number; last_inbound_at: string; last_subject: string | null }>();
  return (res.results ?? []).map((r) => ({
    leadId: r.lead_id,
    fullName: r.full_name,
    unread: Number(r.unread),
    lastInboundAt: r.last_inbound_at,
    lastSubject: r.last_subject,
  }));
}

export async function unreadTotals(db: Db): Promise<{ unread: number; held: number }> {
  try {
    const a = await first<{ n: number }>(db, "SELECT COALESCE(SUM(unread), 0) AS n FROM lead_inbox_state WHERE unread > 0");
    const b = await first<{ n: number }>(db, "SELECT COUNT(*) AS n FROM lead_mail_held WHERE resolved_at IS NULL");
    return { unread: Number(a?.n ?? 0), held: Number(b?.n ?? 0) };
  } catch {
    return { unread: 0, held: 0 };
  }
}
