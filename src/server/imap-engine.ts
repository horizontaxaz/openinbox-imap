// ImapFlow background sync engine:
//   - Tests IMAP + SMTP credentials and auto-detects SPECIAL-USE folders (iCloud, Yahoo, AOL, etc.)
//   - Initial & incremental UID sync feeding raw .eml straight into OpenInbox's ingest() pipeline
//   - Live IMAP IDLE listener on INBOX for near-instant new mail delivery
//   - Lightweight flag reconciliation (\Seen / \Flagged) from remote changes
//   - Durable two-way outbox queue processor (read, unread, star, unstar, move, delete, append_sent)
import { ImapFlow, type ListResponse } from 'imapflow';
import type { Env } from '../worker/env';
import { all, first, run } from '../worker/db/db';
import { loadSettings } from '../worker/db/settings';
import { parseJson } from '../worker/lib/json';
import { errorMessage, HttpError } from '../worker/lib/errors';
import { log, logError } from '../worker/lib/log';
import { DAY, MINUTE } from '../worker/lib/time';
import { SmtpAdapter } from '../worker/providers/smtp';
import { ingest } from '../worker/services/inbound';
import { bumpState } from '../worker/services/mailboxes';
import { storeFor } from '../worker/storage';
import {
  decryptImapPassword,
  registerImapRuntime,
  type ImapAccountRow,
  type ImapConnectionConfig,
  type ImapFolderMap,
} from '../worker/services/imap-accounts';

const INITIAL_MAX_MESSAGES_PER_FOLDER = 250;
const PERIODIC_SYNC_MS = 3 * MINUTE;
const OUTBOX_POLL_MS = 15_000;
const IDLE_RESTART_MIN_MS = 5_000;
const IDLE_RESTART_MAX_MS = 60_000;

function makeImapClient(cfg: { host: string; port: number; secure: boolean; username: string; password: string }): ImapFlow {
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    logger: false,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
}

export function detectFolderMap(list: ListResponse[]): ImapFolderMap {
  const map: ImapFolderMap = { inbox: 'INBOX' };
  const byLower = new Map(list.map((b) => [b.path.toLowerCase(), b.path]));

  for (const box of list) {
    if (box.specialUse === '\\Inbox' || box.path.toUpperCase() === 'INBOX') map.inbox = box.path;
    else if (box.specialUse === '\\Sent' && !map.sent) map.sent = box.path;
    else if (box.specialUse === '\\Drafts' && !map.drafts) map.drafts = box.path;
    else if (box.specialUse === '\\Archive' && !map.archive) map.archive = box.path;
    else if (box.specialUse === '\\Junk' && !map.spam) map.spam = box.path;
    else if (box.specialUse === '\\Trash' && !map.trash) map.trash = box.path;
  }

  const pick = (candidates: string[]): string | undefined => {
    for (const c of candidates) {
      const hit = byLower.get(c.toLowerCase());
      if (hit) return hit;
    }
    return undefined;
  };

  if (!map.sent) map.sent = pick(['Sent', 'Sent Messages', 'Sent Items', 'Sent Mail', '[Gmail]/Sent Mail', 'INBOX.Sent']);
  if (!map.drafts) map.drafts = pick(['Drafts', 'Draft', '[Gmail]/Drafts', 'INBOX.Drafts']);
  if (!map.archive) map.archive = pick(['Archive', 'Archives', 'All Mail', '[Gmail]/All Mail', 'INBOX.Archive']);
  if (!map.spam) map.spam = pick(['Junk', 'Spam', 'Bulk', 'Bulk Mail', '[Gmail]/Spam', 'Junk E-mail', 'INBOX.Junk', 'INBOX.Spam']);
  if (!map.trash) map.trash = pick(['Trash', 'Deleted Messages', 'Deleted Items', 'Bin', '[Gmail]/Trash', 'INBOX.Trash']);

  return map;
}

export async function testImapAndSmtpConnection(config: ImapConnectionConfig): Promise<{ folderMap: ImapFolderMap; folders: string[] }> {
  const client = makeImapClient({
    host: config.imapHost,
    port: config.imapPort,
    secure: config.imapSecure,
    username: config.imapUsername || config.email,
    password: config.password,
  });

  let folderMap: ImapFolderMap;
  let folders: string[];
  try {
    await client.connect();
    const list = await client.list();
    folderMap = detectFolderMap(list);
    folders = list.map((b) => b.path);
  } catch (e) {
    const raw = (e as { responseText?: string; message?: string })?.responseText || errorMessage(e);
    throw new HttpError(400, 'imap_connection_failed', `IMAP login failed (${config.imapHost}:${config.imapPort}): ${raw}`);
  } finally {
    await client.logout().catch(() => client.close());
  }

  try {
    const smtp = new SmtpAdapter({
      host: config.smtpHost,
      port: config.smtpPort,
      security: config.smtpSecurity,
      username: config.smtpUsername || config.email,
      password: config.password,
    });
    await smtp.validate();
  } catch (e) {
    throw new HttpError(400, 'smtp_connection_failed', `IMAP succeeded, but SMTP login failed (${config.smtpHost}:${config.smtpPort}): ${errorMessage(e)}`);
  }

  return { folderMap, folders };
}

interface OutboxRow {
  id: number;
  account_id: number;
  action: 'read' | 'unread' | 'star' | 'unstar' | 'answered' | 'forwarded' | 'move' | 'delete' | 'append_sent';
  payload: string;
  attempts: number;
}

interface IdleHandle {
  stop: () => void;
}

export class ImapSyncManager {
  private stopped = false;
  private syncing = new Set<number>();
  private outboxRunning = new Set<number>();
  private idleHandles = new Map<number, IdleHandle>();
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private outboxTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly env: Env) {
    registerImapRuntime({
      testConnection: testImapAndSmtpConnection,
      syncAccount: (accountId) => this.syncAccount(accountId),
      reloadAccounts: () => void this.reloadAccounts(),
      processOutbox: (accountId) => void this.drainOutbox(accountId),
    });
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.reloadAccounts();
    this.periodicTimer = setInterval(() => {
      void this.syncAllEnabled();
    }, PERIODIC_SYNC_MS);
    this.outboxTimer = setInterval(() => {
      void this.drainOutbox();
    }, OUTBOX_POLL_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    for (const handle of this.idleHandles.values()) handle.stop();
    this.idleHandles.clear();
  }

  async reloadAccounts(): Promise<void> {
    if (this.stopped) return;
    let accounts: ImapAccountRow[];
    try {
      accounts = await all<ImapAccountRow>(this.env.DB, 'SELECT * FROM imap_accounts WHERE sync_enabled = 1');
    } catch {
      // Table may not exist yet before first migration finishes.
      return;
    }

    const activeIds = new Set(accounts.map((a) => a.id));
    for (const [id, handle] of this.idleHandles.entries()) {
      if (!activeIds.has(id)) {
        handle.stop();
        this.idleHandles.delete(id);
      }
    }

    for (const account of accounts) {
      if (!this.idleHandles.has(account.id)) {
        this.startIdleLoop(account.id);
        void this.syncAccount(account.id);
      }
    }
  }

  async syncAllEnabled(): Promise<void> {
    if (this.stopped) return;
    const accounts = await all<{ id: number }>(this.env.DB, 'SELECT id FROM imap_accounts WHERE sync_enabled = 1').catch(() => []);
    for (const a of accounts) {
      await this.syncAccount(a.id).catch((e) => logError('imap.periodic_sync_failed', e, { accountId: a.id }));
    }
  }

  async syncAccount(accountId: number): Promise<void> {
    if (this.stopped || this.syncing.has(accountId)) return;
    this.syncing.add(accountId);

    const account = await first<ImapAccountRow>(this.env.DB, 'SELECT * FROM imap_accounts WHERE id = ?', accountId);
    if (!account || !account.sync_enabled) {
      this.syncing.delete(accountId);
      return;
    }

    await run(this.env.DB, "UPDATE imap_accounts SET status = 'syncing', updated_at = ? WHERE id = ?", Date.now(), accountId);

    let client: ImapFlow | null = null;
    try {
      const password = await decryptImapPassword(this.env, account);
      client = makeImapClient({
        host: account.imap_host,
        port: account.imap_port,
        secure: !!account.imap_secure,
        username: account.imap_username,
        password,
      });
      client.on('error', (err) => logError('imap.sync_client_error', err, { accountId }));
      await client.connect();

      let folderMap = parseJson<ImapFolderMap>(account.folder_map, { inbox: 'INBOX' });
      if (!folderMap.inbox) {
        const list = await client.list();
        folderMap = detectFolderMap(list);
        await run(this.env.DB, 'UPDATE imap_accounts SET folder_map = ? WHERE id = ?', JSON.stringify(folderMap), accountId);
      }

      const targets: { remotePath: string; localFolder: 'inbox' | 'sent' | 'archive' | 'spam' | 'trash' }[] = [
        { remotePath: folderMap.inbox || 'INBOX', localFolder: 'inbox' },
      ];
      if (folderMap.sent) targets.push({ remotePath: folderMap.sent, localFolder: 'sent' });
      if (folderMap.archive) targets.push({ remotePath: folderMap.archive, localFolder: 'archive' });
      if (folderMap.spam) targets.push({ remotePath: folderMap.spam, localFolder: 'spam' });
      if (folderMap.trash) targets.push({ remotePath: folderMap.trash, localFolder: 'trash' });

      const seenPaths = new Set<string>();
      for (const t of targets) {
        if (this.stopped) break;
        if (seenPaths.has(t.remotePath)) continue;
        seenPaths.add(t.remotePath);
        try {
          await this.syncFolder(client, account, t.remotePath, t.localFolder);
        } catch (e) {
          logError('imap.folder_sync_failed', e, { accountId, remotePath: t.remotePath });
        }
      }

      const now = Date.now();
      await run(
        this.env.DB,
        "UPDATE imap_accounts SET status = 'connected', last_sync_at = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        now,
        now,
        accountId,
      );
      log('imap.synced', { accountId, email: account.email });
    } catch (e) {
      const msg = errorMessage(e).slice(0, 500);
      await run(
        this.env.DB,
        "UPDATE imap_accounts SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        msg,
        Date.now(),
        accountId,
      ).catch(() => undefined);
      logError('imap.sync_failed', e, { accountId, email: account.email });
    } finally {
      if (client) await client.logout().catch(() => client?.close());
      this.syncing.delete(accountId);
    }

    await this.drainOutbox(accountId).catch(() => undefined);
  }

  private async syncFolder(
    client: ImapFlow,
    account: ImapAccountRow,
    remotePath: string,
    localFolder: 'inbox' | 'sent' | 'archive' | 'spam' | 'trash',
  ): Promise<void> {
    const lock = await client.getMailboxLock(remotePath);
    try {
      const mailbox = client.mailbox;
      if (!mailbox) return;
      const uidValidity = Number(mailbox.uidValidity ?? 0);

      const state = await first<{ uid_validity: number | null; last_uid: number }>(
        this.env.DB,
        'SELECT uid_validity, last_uid FROM imap_folder_state WHERE account_id = ? AND remote_path = ?',
        account.id,
        remotePath,
      );

      const lastUid = state && state.uid_validity === uidValidity ? state.last_uid : 0;
      let uidsToFetch: number[] = [];

      if (lastUid === 0) {
        const searchCriteria =
          account.initial_sync_days > 0
            ? { since: new Date(Date.now() - account.initial_sync_days * DAY) }
            : { all: true };
        const found = await client.search(searchCriteria, { uid: true });
        if (Array.isArray(found) && found.length) {
          uidsToFetch = found.sort((a, b) => a - b).slice(-INITIAL_MAX_MESSAGES_PER_FOLDER);
        }
      } else {
        const found = await client.search({ uid: `${lastUid + 1}:*` }, { uid: true });
        if (Array.isArray(found) && found.length) {
          uidsToFetch = found.filter((u) => u > lastUid).sort((a, b) => a - b);
        }
      }

      const settings = await loadSettings(this.env.DB);
      let maxUid = lastUid;

      if (uidsToFetch.length) {
        const batchSize = 25;
        for (let i = 0; i < uidsToFetch.length; i += batchSize) {
          if (this.stopped) break;
          const chunk = uidsToFetch.slice(i, i + batchSize);
          for await (const msg of client.fetch(chunk, { uid: true, flags: true, envelope: true, source: true }, { uid: true })) {
            if (!msg.source) continue;
            const bytes = new Uint8Array(msg.source.buffer, msg.source.byteOffset, msg.source.byteLength);
            const flags = msg.flags ? [...msg.flags] : [];
            const isRead = flags.includes('\\Seen');
            const starred = flags.includes('\\Flagged');
            const replied = flags.some((f) => f.toLowerCase() === '\\answered');
            const forwarded = flags.some((f) => f.toLowerCase() === '$forwarded' || f.toLowerCase() === 'forwarded');
            const isSent = localFolder === 'sent';
            const fromEnv = msg.envelope?.from?.[0]?.address ?? '';

            try {
              await ingest({ env: this.env, settings }, bytes, {
                rcpt: account.email,
                envelopeFrom: fromEnv,
                recipient: { mailboxId: account.mailbox_id, address: account.email, via: 'exact' },
                folderOverride: isSent ? 'archive' : localFolder,
                markRead: isRead || isSent,
                starred,
                replied,
                forwarded,
                directionOverride: isSent ? 'out' : 'in',
                skipSpamCheck: true,
                imapMeta: {
                  accountId: account.id,
                  remotePath,
                  uid: msg.uid,
                  uidValidity,
                  flags,
                },
              });
            } catch (e) {
              logError('imap.ingest_failed', e, { accountId: account.id, remotePath, uid: msg.uid });
            }
            if (msg.uid > maxUid) maxUid = msg.uid;
          }
        }
      }

      // Reconcile recent \Seen, \Flagged, \Answered, and $Forwarded flags from remote INBOX so
      // actions taken on mobile or Apple Mail reflect back in OpenInbox.
      if (localFolder === 'inbox' && maxUid > 0) {
        await this.reconcileFlags(client, account, remotePath, uidValidity);
      }

      const now = Date.now();
      await run(
        this.env.DB,
        `INSERT INTO imap_folder_state (account_id, remote_path, local_folder, uid_validity, last_uid, last_sync_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, remote_path) DO UPDATE
           SET local_folder = excluded.local_folder, uid_validity = excluded.uid_validity,
               last_uid = excluded.last_uid, last_sync_at = excluded.last_sync_at`,
        account.id,
        remotePath,
        localFolder,
        uidValidity,
        maxUid,
        now,
      );
    } finally {
      lock.release();
    }
  }

  private async reconcileFlags(client: ImapFlow, account: ImapAccountRow, remotePath: string, uidValidity: number): Promise<void> {
    const tracked = await all<{ message_id: number; thread_id: number; uid: number; is_read: number; is_replied: number; is_forwarded: number; starred: number }>(
      this.env.DB,
      `SELECT im.message_id, m.thread_id, im.uid, m.is_read, m.is_replied, m.is_forwarded, t.starred
         FROM imap_messages im
         JOIN messages m ON m.id = im.message_id
         JOIN threads t ON t.id = m.thread_id
        WHERE im.account_id = ? AND im.remote_path = ? AND im.uid_validity = ?
        ORDER BY im.uid DESC LIMIT 100`,
      account.id,
      remotePath,
      uidValidity,
    );
    if (!tracked.length) return;

    const byUid = new Map(tracked.map((t) => [t.uid, t]));
    const uidList = tracked.map((t) => t.uid);
    const stmts: D1PreparedStatement[] = [];
    const touchedReadThreads = new Set<number>();
    const touchedStatusThreads = new Set<number>();

    for await (const msg of client.fetch(uidList, { uid: true, flags: true }, { uid: true })) {
      const local = byUid.get(msg.uid);
      if (!local) continue;
      const flags = msg.flags ? [...msg.flags] : [];
      const remoteRead = flags.includes('\\Seen') ? 1 : 0;
      const remoteStar = flags.includes('\\Flagged') ? 1 : 0;
      const remoteReplied = flags.some((f) => f.toLowerCase() === '\\answered') ? 1 : 0;
      const remoteForwarded = flags.some((f) => f.toLowerCase() === '$forwarded' || f.toLowerCase() === 'forwarded') ? 1 : 0;
      if (remoteRead !== local.is_read) {
        stmts.push(this.env.DB.prepare('UPDATE messages SET is_read = ? WHERE id = ?').bind(remoteRead, local.message_id));
        touchedReadThreads.add(local.thread_id);
      }
      if (remoteStar !== local.starred) {
        stmts.push(this.env.DB.prepare('UPDATE threads SET starred = ?, updated_at = ? WHERE id = ?').bind(remoteStar, Date.now(), local.thread_id));
      }
      if (remoteReplied && !local.is_replied) {
        stmts.push(this.env.DB.prepare('UPDATE messages SET is_replied = 1 WHERE id = ?').bind(local.message_id));
        touchedStatusThreads.add(local.thread_id);
      }
      if (remoteForwarded && !local.is_forwarded) {
        stmts.push(this.env.DB.prepare('UPDATE messages SET is_forwarded = 1 WHERE id = ?').bind(local.message_id));
        touchedStatusThreads.add(local.thread_id);
      }
    }

    for (const threadId of touchedReadThreads) {
      stmts.push(
        this.env.DB.prepare(
          "UPDATE threads SET unread_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ? AND is_read = 0 AND direction = 'in'), updated_at = ? WHERE id = ?",
        ).bind(threadId, Date.now(), threadId),
      );
    }

    for (const threadId of touchedStatusThreads) {
      stmts.push(
        this.env.DB.prepare(
          `UPDATE threads
              SET has_replied = MAX(has_replied, COALESCE((SELECT MAX(is_replied) FROM messages WHERE thread_id = ?), 0)),
                  has_forwarded = MAX(has_forwarded, COALESCE((SELECT MAX(is_forwarded) FROM messages WHERE thread_id = ?), 0)),
                  updated_at = ?
            WHERE id = ?`,
        ).bind(threadId, threadId, Date.now(), threadId),
      );
    }

    if (stmts.length) {
      stmts.push(bumpState(this.env.DB, account.mailbox_id));
      await this.env.DB.batch(stmts);
    }
  }

  private startIdleLoop(accountId: number): void {
    let active = true;
    let currentClient: ImapFlow | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoff = IDLE_RESTART_MIN_MS;

    const stop = () => {
      active = false;
      if (timer) clearTimeout(timer);
      if (currentClient) {
        currentClient.close();
        currentClient = null;
      }
    };
    this.idleHandles.set(accountId, { stop });

    const runLoop = async () => {
      while (active && !this.stopped) {
        const account = await first<ImapAccountRow>(this.env.DB, 'SELECT * FROM imap_accounts WHERE id = ? AND sync_enabled = 1', accountId).catch(() => null);
        if (!account) {
          this.idleHandles.delete(accountId);
          return;
        }
        try {
          const password = await decryptImapPassword(this.env, account);
          const client = makeImapClient({
            host: account.imap_host,
            port: account.imap_port,
            secure: !!account.imap_secure,
            username: account.imap_username,
            password,
          });
          currentClient = client;

          let closedResolve: (() => void) | null = null;
          const closed = new Promise<void>((resolve) => {
            closedResolve = resolve;
          });

          client.on('close', () => closedResolve?.());
          client.on('error', (err) => {
            logError('imap.idle_error', err, { accountId });
            closedResolve?.();
          });
          client.on('exists', () => {
            void this.syncAccount(accountId);
          });

          await client.connect();
          const folderMap = parseJson<ImapFolderMap>(account.folder_map, { inbox: 'INBOX' });
          const lock = await client.getMailboxLock(folderMap.inbox || 'INBOX');
          backoff = IDLE_RESTART_MIN_MS;
          try {
            // ImapFlow automatically enters IDLE while mailbox lock is open and idle.
            await closed;
          } finally {
            lock.release();
          }
        } catch (e) {
          if (active && !this.stopped) {
            logError('imap.idle_reconnect', e, { accountId, backoffMs: backoff });
          }
        } finally {
          if (currentClient) {
            currentClient.close();
            currentClient = null;
          }
        }

        if (!active || this.stopped) break;
        await new Promise<void>((resolve) => {
          timer = setTimeout(resolve, backoff);
        });
        backoff = Math.min(backoff * 2, IDLE_RESTART_MAX_MS);
      }
    };

    void runLoop();
  }

  async drainOutbox(onlyAccountId?: number): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    const accountIds = onlyAccountId
      ? [onlyAccountId]
      : (
          await all<{ account_id: number }>(
            this.env.DB,
            'SELECT DISTINCT account_id FROM imap_sync_queue WHERE next_attempt_at <= ? LIMIT 10',
            now,
          ).catch(() => [])
        ).map((r) => r.account_id);

    for (const accountId of accountIds) {
      if (this.outboxRunning.has(accountId)) continue;
      this.outboxRunning.add(accountId);
      try {
        await this.processAccountOutbox(accountId);
      } finally {
        this.outboxRunning.delete(accountId);
      }
    }
  }

  private async processAccountOutbox(accountId: number): Promise<void> {
    const now = Date.now();
    const jobs = await all<OutboxRow>(
      this.env.DB,
      'SELECT id, account_id, action, payload, attempts FROM imap_sync_queue WHERE account_id = ? AND next_attempt_at <= ? ORDER BY id ASC LIMIT 50',
      accountId,
      now,
    );
    if (!jobs.length) return;

    const account = await first<ImapAccountRow>(this.env.DB, 'SELECT * FROM imap_accounts WHERE id = ? AND sync_enabled = 1', accountId);
    if (!account) {
      await run(this.env.DB, 'DELETE FROM imap_sync_queue WHERE account_id = ?', accountId);
      return;
    }

    let client: ImapFlow | null = null;
    try {
      const password = await decryptImapPassword(this.env, account);
      client = makeImapClient({
        host: account.imap_host,
        port: account.imap_port,
        secure: !!account.imap_secure,
        username: account.imap_username,
        password,
      });
      client.on('error', (err) => logError('imap.outbox_client_error', err, { accountId }));
      await client.connect();
      const folderMap = parseJson<ImapFolderMap>(account.folder_map, { inbox: 'INBOX' });
      const settings = await loadSettings(this.env.DB);

      for (const job of jobs) {
        if (this.stopped) break;
        try {
          const p = parseJson<{
            messageId?: number;
            remotePath?: string;
            uid?: number;
            targetFolder?: 'inbox' | 'archive' | 'spam' | 'trash';
            rawKey?: string;
            rawStore?: 'd1' | 'r2';
          }>(job.payload, {});

          if (job.action === 'append_sent') {
            if (folderMap.sent && p.rawKey && p.rawStore) {
              const store = await storeFor(this.env, settings, p.rawStore);
              const bytes = await store?.get(p.rawKey);
              if (bytes) {
                await client.append(folderMap.sent, Buffer.from(bytes), ['\\Seen']);
              }
            }
          } else if (p.remotePath && p.uid) {
            const lock = await client.getMailboxLock(p.remotePath);
            try {
              if (job.action === 'read') {
                await client.messageFlagsAdd(String(p.uid), ['\\Seen'], { uid: true });
              } else if (job.action === 'unread') {
                await client.messageFlagsRemove(String(p.uid), ['\\Seen'], { uid: true });
              } else if (job.action === 'star') {
                await client.messageFlagsAdd(String(p.uid), ['\\Flagged'], { uid: true });
              } else if (job.action === 'unstar') {
                await client.messageFlagsRemove(String(p.uid), ['\\Flagged'], { uid: true });
              } else if (job.action === 'answered') {
                await client.messageFlagsAdd(String(p.uid), ['\\Answered'], { uid: true });
              } else if (job.action === 'forwarded') {
                // Some IMAP servers reject custom keywords like $Forwarded; ignore cleanly if unsupported.
                await client.messageFlagsAdd(String(p.uid), ['$Forwarded'], { uid: true }).catch(() => undefined);
              } else if (job.action === 'delete') {
                await client.messageDelete(String(p.uid), { uid: true });
              } else if (job.action === 'move' && p.targetFolder) {
                const dest =
                  p.targetFolder === 'inbox'
                    ? folderMap.inbox || 'INBOX'
                    : p.targetFolder === 'archive'
                      ? folderMap.archive
                      : p.targetFolder === 'spam'
                        ? folderMap.spam
                        : folderMap.trash;
                if (dest && dest !== p.remotePath) {
                  const res = await client.messageMove(String(p.uid), dest, { uid: true });
                  const newUid = res && typeof res === 'object' && 'uidMap' in res ? res.uidMap?.get(p.uid) : undefined;
                  if (p.messageId && newUid) {
                    await run(
                      this.env.DB,
                      'UPDATE imap_messages SET remote_path = ?, uid = ? WHERE message_id = ?',
                      dest,
                      newUid,
                      p.messageId,
                    );
                  } else if (p.messageId) {
                    await run(this.env.DB, 'DELETE FROM imap_messages WHERE message_id = ?', p.messageId);
                  }
                }
              }
            } finally {
              lock.release();
            }
          }

          await run(this.env.DB, 'DELETE FROM imap_sync_queue WHERE id = ?', job.id);
        } catch (e) {
          const attempts = job.attempts + 1;
          if (attempts >= 5) {
            logError('imap.outbox_job_dropped', e, { jobId: job.id, action: job.action });
            await run(this.env.DB, 'DELETE FROM imap_sync_queue WHERE id = ?', job.id);
          } else {
            const delay = Math.min(2 ** attempts * 15_000, 10 * MINUTE);
            await run(
              this.env.DB,
              'UPDATE imap_sync_queue SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?',
              attempts,
              Date.now() + delay,
              errorMessage(e).slice(0, 500),
              job.id,
            );
          }
        }
      }
    } catch (e) {
      logError('imap.outbox_connect_failed', e, { accountId });
    } finally {
      if (client) await client.logout().catch(() => client?.close());
    }
  }
}
