-- IMAP / SMTP external mailbox accounts, per-folder UID sync state, message mapping, and
-- two-way sync outbox queue for self-hosted Docker / SQLite deployments.

CREATE TABLE imap_accounts (
  id INTEGER PRIMARY KEY,
  mailbox_id INTEGER NOT NULL UNIQUE REFERENCES mailboxes (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider_preset TEXT NOT NULL DEFAULT 'custom',
  email TEXT NOT NULL COLLATE NOCASE,
  display_name TEXT NOT NULL DEFAULT '',
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_secure INTEGER NOT NULL DEFAULT 1,
  imap_username TEXT NOT NULL,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL DEFAULT 465,
  smtp_security TEXT NOT NULL DEFAULT 'tls' CHECK (smtp_security IN ('tls', 'starttls')),
  smtp_username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  sync_enabled INTEGER NOT NULL DEFAULT 1,
  sync_two_way INTEGER NOT NULL DEFAULT 1,
  initial_sync_days INTEGER NOT NULL DEFAULT 30,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'syncing', 'connected', 'error')),
  last_sync_at INTEGER,
  last_error TEXT,
  folder_map TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX imap_accounts_user ON imap_accounts (user_id);

CREATE TABLE imap_folder_state (
  account_id INTEGER NOT NULL REFERENCES imap_accounts (id) ON DELETE CASCADE,
  remote_path TEXT NOT NULL,
  local_folder TEXT NOT NULL CHECK (local_folder IN ('inbox', 'sent', 'archive', 'spam', 'trash')),
  uid_validity INTEGER,
  last_uid INTEGER NOT NULL DEFAULT 0,
  last_sync_at INTEGER,
  PRIMARY KEY (account_id, remote_path)
);

CREATE TABLE imap_messages (
  message_id INTEGER PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES imap_accounts (id) ON DELETE CASCADE,
  remote_path TEXT NOT NULL,
  uid INTEGER NOT NULL,
  uid_validity INTEGER NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]',
  UNIQUE (account_id, remote_path, uid_validity, uid)
);
CREATE INDEX imap_messages_account_path ON imap_messages (account_id, remote_path, uid);

CREATE TABLE imap_sync_queue (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES imap_accounts (id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('read', 'unread', 'star', 'unstar', 'move', 'delete', 'append_sent')),
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX imap_sync_queue_due ON imap_sync_queue (account_id, next_attempt_at);
