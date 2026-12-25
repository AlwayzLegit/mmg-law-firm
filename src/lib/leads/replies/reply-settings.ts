/**
 * The two settings an owner keeps in the admin (docs/lead-replies.md):
 *
 *   approver_emails     who gets an email when a reply waits for approval. Empty by default,
 *                       so nobody is emailed until an owner adds an address.
 *   client_from_name,   the From line of mail a person outside the firm reads (replies, sent
 *   client_from_email   drafts, the instant note). Empty: the default below, the site config's
 *                       intake address with the firm's name. Used only while LEAD_CLIENT_SENDER
 *                       is "on"; system mail (sign-in links, staff alerts) keeps RESEND_FROM_EMAIL.
 *
 * The address must be on the firm's own mail domain: that is the domain the mail provider signs
 * for, and an address anywhere else would fail the recipient's sender check.
 */
import { FIRM } from "@/lib/constants";

import { first, run, type Db } from "./store";

export const MAX_APPROVERS = 10;

export type ReplySettings = {
  approverEmails: string[];
  clientFromName: string | null;
  clientFromEmail: string | null;
};

export const EMPTY_SETTINGS: ReplySettings = {
  approverEmails: [],
  clientFromName: null,
  clientFromEmail: null,
};

export const DEFAULT_CLIENT_FROM = { name: FIRM.legalName, email: FIRM.intakeEmail };

const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,180}\.[a-z]{2,24}$/;

export function firmMailDomain(): string {
  return FIRM.intakeEmail.slice(FIRM.intakeEmail.lastIndexOf("@") + 1).toLowerCase();
}

/** A list typed as text (commas, spaces or lines) to clean, unique addresses. Null: one is not an address. */
export function parseApprovers(text: string): string[] | null {
  const parts = text
    .split(/[\s,;]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.some((p) => !EMAIL.test(p))) return null;
  return [...new Set(parts)].slice(0, MAX_APPROVERS);
}

/** The From name with anything that could break out of the header removed. */
export function cleanFromName(name: string): string {
  return name.replace(/[\r\n"<>\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Why a From address is refused, or null when it is fine. */
export function fromEmailProblem(email: string): string | null {
  const v = email.trim().toLowerCase();
  if (!EMAIL.test(v)) return "That is not an email address.";
  if (!v.endsWith(`@${firmMailDomain()}`))
    return `The address must end in @${firmMailDomain()}.`;
  return null;
}

/** The From header for client-facing mail: "Name" <address>. Bad stored values fall back to the default. */
export function clientFromHeader(settings: ReplySettings): string {
  const name = cleanFromName(settings.clientFromName ?? "") || DEFAULT_CLIENT_FROM.name;
  const stored = (settings.clientFromEmail ?? "").trim().toLowerCase();
  const email = stored && !fromEmailProblem(stored) ? stored : DEFAULT_CLIENT_FROM.email;
  return `"${name}" <${email}>`;
}

/** The stored settings. Empty when there is no row, no table or no database. Never throws. */
export async function readReplySettings(db: Db | null): Promise<ReplySettings> {
  if (!db) return EMPTY_SETTINGS;
  try {
    const row = await first<{
      approver_emails: string;
      client_from_name: string | null;
      client_from_email: string | null;
    }>(
      db,
      "SELECT approver_emails, client_from_name, client_from_email FROM lead_reply_settings WHERE id = 1",
    );
    if (!row) return EMPTY_SETTINGS;
    let approverEmails: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.approver_emails);
      if (Array.isArray(parsed))
        approverEmails = parsed
          .filter((e): e is string => typeof e === "string" && EMAIL.test(e))
          .slice(0, MAX_APPROVERS);
    } catch {
      approverEmails = [];
    }
    return {
      approverEmails,
      clientFromName: row.client_from_name,
      clientFromEmail: row.client_from_email,
    };
  } catch {
    return EMPTY_SETTINGS;
  }
}

export async function saveApprovers(
  db: Db,
  emails: string[],
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  await run(
    db,
    `INSERT INTO lead_reply_settings (id, approver_emails, updated_at, updated_by) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET approver_emails = excluded.approver_emails,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    JSON.stringify(emails),
    now.toISOString(),
    userId,
  );
}

export async function saveClientSender(
  db: Db,
  sender: { name: string | null; email: string | null },
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  await run(
    db,
    `INSERT INTO lead_reply_settings (id, client_from_name, client_from_email, updated_at, updated_by)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET client_from_name = excluded.client_from_name,
       client_from_email = excluded.client_from_email,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    sender.name,
    sender.email,
    now.toISOString(),
    userId,
  );
}
