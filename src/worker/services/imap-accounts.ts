// External IMAP/SMTP account management, encrypted app-password storage, and two-way sync queue.
import type { Env } from '../env';
import type { SessionUser } from '../types';
import { all, first, placeholders, run } from '../db/db';
import { decrypt, encrypt } from '../lib/crypto';
import { badRequest, conflict, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { parseJson } from '../lib/json';
import { domainOf, isValidAddress, normalizeAddress } from '../mail/address';
import { IMAP_PRESETS, type ImapPresetId } from '../../shared/imap-presets';
import { assertAddressFree, bumpState, deleteMailbox, mailboxStatements, memberStatement } from './mailboxes';
import { deleteBlobs } from './threads';
import { loadSettings } from '../db/settings';

export interface ImapFolderMap {
  inbox: string;
  sent?: string;
  drafts?: string;
  archive?: string;
  spam?: string;
  trash?: string;
}

export interface ImapAccountRow {
  id: number;
  mailbox_id: number;
  user_id: number;
  provider_preset: ImapPresetId;
  email: string;
  display_name: string;
  imap_host: string;
  imap_port: number;
  imap_secure: number;
  imap_username: string;
  smtp_host: string;
  smtp_port: number;
  smtp_security: 'tls' | 'starttls';
  smtp_username: string;
  password_enc: string;
  sync_enabled: number;
  sync_two_way: number;
  initial_sync_days: number;
  status: 'pending' | 'syncing' | 'connected' | 'error';
  last_sync_at: number | null;
  last_error: string | null;
  folder_map: string;
  created_at: number;
  updated_at: number;
}

export interface ImapAccountMember {
  userId: number;
  name: string;
  email: string;
  canSend: boolean;
}

export interface ImapAccountSummary {
  id: number;
  mailboxId: number;
  providerPreset: ImapPresetId;
  email: string;
  displayName: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapUsername: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: 'tls' | 'starttls';
  smtpUsername: string;
  syncEnabled: boolean;
  syncTwoWay: boolean;
  initialSyncDays: number;
  status: 'pending' | 'syncing' | 'connected' | 'error';
  lastSyncAt: number | null;
  lastError: string | null;
  folderMap: ImapFolderMap;
  messageCount: number;
  members: ImapAccountMember[];
  createdAt: number;
}

export interface ImapConnectionConfig {
  email: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapUsername: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: 'tls' | 'starttls';
  smtpUsername: string;
  password: string;
}

export interface CreateImapAccountInput extends ImapConnectionConfig {
  providerPreset?: ImapPresetId;
  displayName?: string;
  syncEnabled?: boolean;
  syncTwoWay?: boolean;
  initialSyncDays?: number;
}

export interface UpdateImapAccountInput {
  displayName?: string;
  imapHost?: string;
  imapPort?: number;
  imapSecure?: boolean;
  imapUsername?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecurity?: 'tls' | 'starttls';
  smtpUsername?: string;
  password?: string;
  syncEnabled?: boolean;
  syncTwoWay?: boolean;
  initialSyncDays?: number;
}

export interface ImapRuntimeHooks {
  testConnection(config: ImapConnectionConfig): Promise<{ folderMap: ImapFolderMap; folders: string[] }>;
  syncAccount(accountId: number): Promise<void>;
  reloadAccounts(): void;
  processOutbox(accountId?: number): void;
}

let runtimeHooks: ImapRuntimeHooks | null = null;

export function registerImapRuntime(hooks: ImapRuntimeHooks): void {
  runtimeHooks = hooks;
}

export function getImapRuntime(): ImapRuntimeHooks | null {
  return runtimeHooks;
}

function isAdminUser(user: Pick<SessionUser, 'role'>): boolean {
  return user.role === 'owner' || user.role === 'admin';
}

function toSummary(row: ImapAccountRow & { message_count?: number }, members: ImapAccountMember[] = []): ImapAccountSummary {
  return {
    id: row.id,
    mailboxId: row.mailbox_id,
    providerPreset: row.provider_preset,
    email: row.email,
    displayName: row.display_name,
    imapHost: row.imap_host,
    imapPort: row.imap_port,
    imapSecure: !!row.imap_secure,
    imapUsername: row.imap_username,
    smtpHost: row.smtp_host,
    smtpPort: row.smtp_port,
    smtpSecurity: row.smtp_security,
    smtpUsername: row.smtp_username,
    syncEnabled: !!row.sync_enabled,
    syncTwoWay: !!row.sync_two_way,
    initialSyncDays: row.initial_sync_days,
    status: row.status,
    lastSyncAt: row.last_sync_at,
    lastError: row.last_error,
    folderMap: parseJson<ImapFolderMap>(row.folder_map, { inbox: 'INBOX' }),
    messageCount: row.message_count ?? 0,
    members,
    createdAt: row.created_at,
  };
}

export async function listImapAccounts(db: D1Database, user: Pick<SessionUser, 'id' | 'role'>): Promise<ImapAccountSummary[]> {
  const rows = isAdminUser(user)
    ? await all<ImapAccountRow & { message_count: number }>(
        db,
        `SELECT a.*, (SELECT COUNT(*) FROM messages m WHERE m.mailbox_id = a.mailbox_id) AS message_count
           FROM imap_accounts a
          ORDER BY a.created_at ASC`,
      )
    : await all<ImapAccountRow & { message_count: number }>(
        db,
        `SELECT a.*, (SELECT COUNT(*) FROM messages m WHERE m.mailbox_id = a.mailbox_id) AS message_count
           FROM imap_accounts a
           JOIN mailbox_members mm ON mm.mailbox_id = a.mailbox_id AND mm.user_id = ?
          ORDER BY a.created_at ASC`,
        user.id,
      );
  if (!rows.length) return [];
  const mbIds = rows.map((r) => r.mailbox_id);
  const memberRows = await all<{ mailbox_id: number; user_id: number; name: string; email: string; can_send: number }>(
    db,
    `SELECT mm.mailbox_id, mm.user_id, u.name, u.email, mm.can_send
       FROM mailbox_members mm
       JOIN users u ON u.id = mm.user_id
      WHERE mm.mailbox_id IN (${placeholders(mbIds.length)})
      ORDER BY u.name, u.email`,
    ...mbIds,
  );
  return rows.map((row) =>
    toSummary(
      row,
      memberRows
        .filter((m) => m.mailbox_id === row.mailbox_id)
        .map((m) => ({ userId: m.user_id, name: m.name, email: m.email, canSend: !!m.can_send })),
    ),
  );
}

export async function getImapAccount(db: D1Database, accountId: number, user: Pick<SessionUser, 'id' | 'role'>): Promise<ImapAccountRow> {
  const row = isAdminUser(user)
    ? await first<ImapAccountRow>(db, 'SELECT * FROM imap_accounts WHERE id = ?', accountId)
    : await first<ImapAccountRow>(
        db,
        `SELECT a.* FROM imap_accounts a
           JOIN mailbox_members mm ON mm.mailbox_id = a.mailbox_id AND mm.user_id = ?
          WHERE a.id = ?`,
        user.id,
        accountId,
      );
  if (!row) throw notFound('IMAP account not found.');
  return row;
}

export async function getImapAccountByMailbox(db: D1Database, mailboxId: number): Promise<ImapAccountRow | null> {
  return first<ImapAccountRow>(db, 'SELECT * FROM imap_accounts WHERE mailbox_id = ?', mailboxId);
}

export async function decryptImapPassword(env: Env, account: Pick<ImapAccountRow, 'password_enc'>): Promise<string> {
  return decrypt(env, account.password_enc);
}

// Ensures a domain row exists for external providers (icloud.com, yahoo.com, aol.com, etc.)
// so OpenInbox's mailboxes/addresses foreign keys stay valid without needing Cloudflare DNS.
export async function ensureExternalDomain(db: D1Database, domainName: string): Promise<number> {
  const clean = domainName.trim().toLowerCase();
  const existing = await first<{ id: number }>(db, 'SELECT id FROM domains WHERE name = ?', clean);
  if (existing) return existing.id;
  const id = newId();
  const now = Date.now();
  await run(
    db,
    "INSERT INTO domains (id, name, zone_id, status, created_at) VALUES (?, ?, ?, 'active', ?)",
    id,
    clean,
    `imap:${clean}`,
    now,
  );
  return id;
}

export async function createImapAccount(
  env: Env,
  user: Pick<SessionUser, 'id' | 'name' | 'role'>,
  input: CreateImapAccountInput,
  folderMap: ImapFolderMap = { inbox: 'INBOX' },
): Promise<ImapAccountSummary> {
  const email = normalizeAddress(input.email);
  if (!isValidAddress(email)) throw badRequest('Enter a valid email address.');
  await assertAddressFree(env.DB, email);

  const preset = input.providerPreset ?? 'custom';
  if (!(preset in IMAP_PRESETS)) throw badRequest('Unknown provider preset.');

  const domainId = await ensureExternalDomain(env.DB, domainOf(email));
  const displayName = (input.displayName ?? user.name ?? email.split('@')[0]).trim();
  const { mailboxId, statements } = mailboxStatements(env.DB, {
    domainId,
    address: email,
    displayName,
    kind: 'personal',
  });

  const accountId = newId();
  const now = Date.now();
  const passwordEnc = await encrypt(env, input.password);

  try {
    await env.DB.batch([
      ...statements,
      memberStatement(env.DB, mailboxId, user.id, true),
      env.DB.prepare(
        `INSERT INTO imap_accounts (
           id, mailbox_id, user_id, provider_preset, email, display_name,
           imap_host, imap_port, imap_secure, imap_username,
           smtp_host, smtp_port, smtp_security, smtp_username,
           password_enc, sync_enabled, sync_two_way, initial_sync_days,
           status, folder_map, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      ).bind(
        accountId,
        mailboxId,
        user.id,
        preset,
        email,
        displayName,
        input.imapHost.trim(),
        input.imapPort,
        input.imapSecure ? 1 : 0,
        (input.imapUsername || email).trim(),
        input.smtpHost.trim(),
        input.smtpPort,
        input.smtpSecurity,
        (input.smtpUsername || email).trim(),
        passwordEnc,
        input.syncEnabled === false ? 0 : 1,
        input.syncTwoWay === false ? 0 : 1,
        input.initialSyncDays ?? 30,
        JSON.stringify(folderMap),
        now,
        now,
      ),
      bumpState(env.DB, mailboxId),
    ]);
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) {
      throw conflict(`${email} is already connected.`);
    }
    throw e;
  }

  runtimeHooks?.reloadAccounts();
  const allAccounts = await listImapAccounts(env.DB, user);
  const created = allAccounts.find((a) => a.id === accountId);
  if (created) return created;
  const row = await getImapAccount(env.DB, accountId, user);
  return toSummary(row);
}

export async function updateImapAccount(
  env: Env,
  user: Pick<SessionUser, 'id' | 'role'>,
  accountId: number,
  patch: UpdateImapAccountInput,
  folderMap?: ImapFolderMap,
): Promise<ImapAccountSummary> {
  const existing = await getImapAccount(env.DB, accountId, user);
  const now = Date.now();
  const passwordEnc = patch.password ? await encrypt(env, patch.password) : existing.password_enc;
  const displayName = patch.displayName !== undefined ? patch.displayName.trim() : existing.display_name;

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE imap_accounts
          SET display_name = ?, imap_host = ?, imap_port = ?, imap_secure = ?, imap_username = ?,
              smtp_host = ?, smtp_port = ?, smtp_security = ?, smtp_username = ?,
              password_enc = ?, sync_enabled = ?, sync_two_way = ?, initial_sync_days = ?,
              folder_map = ?, last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).bind(
      displayName,
      (patch.imapHost ?? existing.imap_host).trim(),
      patch.imapPort ?? existing.imap_port,
      patch.imapSecure !== undefined ? (patch.imapSecure ? 1 : 0) : existing.imap_secure,
      (patch.imapUsername ?? existing.imap_username).trim(),
      (patch.smtpHost ?? existing.smtp_host).trim(),
      patch.smtpPort ?? existing.smtp_port,
      patch.smtpSecurity ?? existing.smtp_security,
      (patch.smtpUsername ?? existing.smtp_username).trim(),
      passwordEnc,
      patch.syncEnabled !== undefined ? (patch.syncEnabled ? 1 : 0) : existing.sync_enabled,
      patch.syncTwoWay !== undefined ? (patch.syncTwoWay ? 1 : 0) : existing.sync_two_way,
      patch.initialSyncDays ?? existing.initial_sync_days,
      folderMap ? JSON.stringify(folderMap) : existing.folder_map,
      now,
      accountId,
    ),
    env.DB.prepare('UPDATE mailboxes SET display_name = ? WHERE id = ?').bind(displayName, existing.mailbox_id),
    bumpState(env.DB, existing.mailbox_id),
  ]);

  runtimeHooks?.reloadAccounts();
  const allAccounts = await listImapAccounts(env.DB, user);
  const found = allAccounts.find((a) => a.id === accountId);
  if (found) return found;
  const updated = await getImapAccount(env.DB, accountId, user);
  return toSummary(updated);
}

export async function removeImapAccount(env: Env, user: Pick<SessionUser, 'id' | 'role'>, accountId: number): Promise<void> {
  const existing = await getImapAccount(env.DB, accountId, user);
  const blobs = await deleteMailbox(env.DB, existing.mailbox_id);
  const settings = await loadSettings(env.DB);
  const raws = [
    ...blobs.d1.map((k) => ({ raw_key: k, raw_store: 'd1' as const })),
    ...blobs.r2.map((k) => ({ raw_key: k, raw_store: 'r2' as const })),
  ];
  await deleteBlobs(env, settings, raws);
  runtimeHooks?.reloadAccounts();
}

// Enqueue two-way IMAP mutations for thread actions (read, unread, star, unstar, move, delete).
export async function enqueueImapThreadAction(
  db: D1Database,
  threads: { id: number; mailboxId: number }[],
  action: string,
): Promise<void> {
  const folderActionMap: Record<string, 'inbox' | 'archive' | 'spam' | 'trash'> = {
    inbox: 'inbox',
    notspam: 'inbox',
    archive: 'archive',
    spam: 'spam',
    trash: 'trash',
  };
  const isFlagAction = action === 'read' || action === 'unread' || action === 'star' || action === 'unstar';
  const targetFolder = folderActionMap[action];
  const isDelete = action === 'delete';
  if (!isFlagAction && !targetFolder && !isDelete) return;
  if (!threads.length) return;

  const ids = threads.map((t) => t.id);
  const rows = await all<{
    message_id: number;
    account_id: number;
    remote_path: string;
    uid: number;
    uid_validity: number;
    sync_two_way: number;
  }>(
    db,
    `SELECT im.message_id, im.account_id, im.remote_path, im.uid, im.uid_validity, a.sync_two_way
       FROM imap_messages im
       JOIN messages m ON m.id = im.message_id
       JOIN imap_accounts a ON a.id = im.account_id
      WHERE m.thread_id IN (${placeholders(ids.length)}) AND a.sync_enabled = 1 AND a.sync_two_way = 1`,
    ...ids,
  );
  if (!rows.length) return;

  const now = Date.now();
  const queueAction = isDelete ? 'delete' : targetFolder ? 'move' : (action as 'read' | 'unread' | 'star' | 'unstar');
  const stmts: D1PreparedStatement[] = [];
  const touchedAccounts = new Set<number>();

  for (const r of rows) {
    touchedAccounts.add(r.account_id);
    const payload = JSON.stringify({
      messageId: r.message_id,
      remotePath: r.remote_path,
      uid: r.uid,
      uidValidity: r.uid_validity,
      targetFolder: targetFolder ?? undefined,
    });
    stmts.push(
      db
        .prepare(
          'INSERT INTO imap_sync_queue (id, account_id, action, payload, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
        )
        .bind(newId(), r.account_id, queueAction, payload, now, now),
    );
  }

  if (stmts.length) {
    await db.batch(stmts);
    for (const accId of touchedAccounts) {
      runtimeHooks?.processOutbox(accId);
    }
  }
}

// Queue appending a sent .eml to the remote IMAP Sent folder for providers that don't auto-append
// sent messages on SMTP (e.g. iCloud, Fastmail, custom servers). Yahoo, AOL, and Gmail already save
// SMTP-sent messages to Sent automatically.
export async function maybeEnqueueAppendSent(db: D1Database, mailboxId: number, rawKey: string | null, rawStore: 'd1' | 'r2' | null): Promise<void> {
  if (!rawKey || !rawStore) return;
  const account = await getImapAccountByMailbox(db, mailboxId);
  if (!account || !account.sync_enabled || !account.sync_two_way) return;
  if (account.provider_preset === 'yahoo' || account.provider_preset === 'aol' || account.provider_preset === 'gmail') return;
  const now = Date.now();
  await run(
    db,
    "INSERT INTO imap_sync_queue (id, account_id, action, payload, attempts, next_attempt_at, created_at) VALUES (?, ?, 'append_sent', ?, 0, ?, ?)",
    newId(),
    account.id,
    JSON.stringify({ rawKey, rawStore }),
    now,
    now,
  );
  runtimeHooks?.processOutbox(account.id);
}

// Queue adding \Answered or $Forwarded IMAP flags on a single message after replying or forwarding.
export async function enqueueImapMessageFlag(
  db: D1Database,
  messageId: number,
  action: 'answered' | 'forwarded',
): Promise<void> {
  const row = await first<{
    account_id: number;
    remote_path: string;
    uid: number;
    uid_validity: number;
  }>(
    db,
    `SELECT im.account_id, im.remote_path, im.uid, im.uid_validity
       FROM imap_messages im
       JOIN imap_accounts a ON a.id = im.account_id
      WHERE im.message_id = ? AND a.sync_enabled = 1 AND a.sync_two_way = 1`,
    messageId,
  );
  if (!row) return;
  const now = Date.now();
  await run(
    db,
    'INSERT INTO imap_sync_queue (id, account_id, action, payload, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    newId(),
    row.account_id,
    action,
    JSON.stringify({
      messageId,
      remotePath: row.remote_path,
      uid: row.uid,
      uidValidity: row.uid_validity,
    }),
    now,
    now,
  );
  runtimeHooks?.processOutbox(row.account_id);
}
