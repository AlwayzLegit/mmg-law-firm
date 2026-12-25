-- Automatic lead replies: the instant note, sorting, the approval queue, the inbox and the
-- client-facing sender (docs/lead-replies.md).
--
-- Additive: new tables and indexes only, no existing table is touched, safe to run twice.
-- Nothing reads these tables while the flags are off (LEAD_INSTANT_NOTE_SINCE, LEAD_SORTING,
-- LEAD_APPROVAL_QUEUE, LEAD_INBOX, LEAD_CLIENT_SENDER), so the code may ship before this file is
-- applied. Apply it to a target's database before turning any of the five on there.
-- No row-level policy names these tables: only the service client reads or writes them, after
-- the caller's own admin check (src/lib/db/policies.ts: a table with no policy is closed).

-- One row per sorted enquiry: the class, why, and who decided (the rules or the model).
-- approval is 'pending' while an important enquiry waits for an owner or staff press.
CREATE TABLE IF NOT EXISTS lead_triage (
  lead_id                  TEXT PRIMARY KEY REFERENCES leads (id) ON DELETE CASCADE,
  class                    TEXT NOT NULL CHECK (class IN ('spam', 'important', 'simple')),
  reasons                  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reasons)),
  source                   TEXT NOT NULL CHECK (source IN ('rules', 'model')),
  model_state              TEXT,
  approval                 TEXT CHECK (approval IN ('pending', 'sent', 'dropped')),
  approval_by              TEXT,
  approval_at              TEXT,
  alerted_at               TEXT,
  reminded_15_at           TEXT,
  reminded_60_at           TEXT,
  created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS lead_triage_pending_idx ON lead_triage (created_at) WHERE approval = 'pending';

-- One row per instant note tried. email_key is the SHA-256 of the lower-cased address, never
-- the address itself, so the 24 hour rule holds no personal data of its own.
CREATE TABLE IF NOT EXISTS lead_auto_notes (
  id                       TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  lead_id                  TEXT NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  email_key                TEXT NOT NULL,
  created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS lead_auto_notes_key_idx ON lead_auto_notes (email_key, created_at);

-- The random key inside an enquiry's Reply-To address (reply+<key><signature>@inbox...). The
-- address never holds the lead id; this table is the only way from a key to its enquiry.
CREATE TABLE IF NOT EXISTS lead_reply_keys (
  reply_key                TEXT PRIMARY KEY,
  lead_id                  TEXT NOT NULL UNIQUE REFERENCES leads (id) ON DELETE CASCADE,
  created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Unread replies per enquiry. unread goes back to 0 when an admin opens the enquiry.
CREATE TABLE IF NOT EXISTS lead_inbox_state (
  lead_id                  TEXT PRIMARY KEY REFERENCES leads (id) ON DELETE CASCADE,
  unread                   INTEGER NOT NULL DEFAULT 0,
  last_inbound_at          TEXT,
  read_at                  TEXT,
  read_by                  TEXT
);
CREATE INDEX IF NOT EXISTS lead_inbox_state_unread_idx ON lead_inbox_state (last_inbound_at DESC) WHERE unread > 0;

-- The holding list: mail the inbox would not put on an enquiry (unknown address, bad
-- signature, a sender that is not the enquirer, a failed sender check). lead_id is set only
-- when the address was valid, so a person can attach the message by hand.
CREATE TABLE IF NOT EXISTS lead_mail_held (
  id                       TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  message_id               TEXT UNIQUE,
  reason                   TEXT NOT NULL,
  lead_id                  TEXT REFERENCES leads (id) ON DELETE SET NULL,
  from_address             TEXT NOT NULL,
  to_address               TEXT NOT NULL,
  subject                  TEXT,
  body                     TEXT NOT NULL,
  received_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at              TEXT,
  resolved_by              TEXT,
  resolution               TEXT CHECK (resolution IN ('attached', 'dismissed'))
);
CREATE INDEX IF NOT EXISTS lead_mail_held_open_idx ON lead_mail_held (received_at DESC) WHERE resolved_at IS NULL;

-- One row, id = 1: who is alerted about a reply waiting for approval (empty by default) and
-- the client-facing From name and address (empty: the default of src/lib/leads/reply-settings.ts).
CREATE TABLE IF NOT EXISTS lead_reply_settings (
  id                       INTEGER PRIMARY KEY NOT NULL DEFAULT 1 CHECK (id = 1),
  approver_emails          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(approver_emails)),
  client_from_name         TEXT,
  client_from_email        TEXT,
  updated_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_by               TEXT
);
