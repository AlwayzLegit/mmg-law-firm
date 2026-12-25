/**
 * The six tables of migrations/d1/0003_lead_replies.sql. They exist in D1 only (the site left
 * Postgres at OPS-367), have no row-level policy, and are read and written with plain SQL
 * through the service binding after the caller's own admin check.
 */
export const LEAD_REPLY_TABLES = [
  "lead_auto_notes",
  "lead_inbox_state",
  "lead_mail_held",
  "lead_reply_keys",
  "lead_reply_settings",
  "lead_triage",
] as const;
