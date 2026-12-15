// IMAP/SMTP external account management routes (/api/imap/*).
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../types';
import { body, intParam } from '../lib/validate';
import { currentUser, requireAdmin } from '../auth/middleware';
import { HttpError } from '../lib/errors';
import { IMAP_PRESET_LIST, IMAP_PRESETS, type ImapPresetId } from '../../shared/imap-presets';
import {
  createImapAccount,
  decryptImapPassword,
  getImapAccount,
  getImapRuntime,
  listImapAccounts,
  removeImapAccount,
  updateImapAccount,
  type ImapFolderMap,
} from '../services/imap-accounts';

const presetEnum = z.enum(['icloud', 'yahoo', 'aol', 'gmail', 'fastmail', 'custom']);

const imapTestSchema = z.object({
  email: z.string().trim().email(),
  imapHost: z.string().trim().min(1).max(255),
  imapPort: z.number().int().min(1).max(65535).default(993),
  imapSecure: z.boolean().default(true),
  imapUsername: z.string().trim().max(255).optional(),
  smtpHost: z.string().trim().min(1).max(255),
  smtpPort: z.number().int().min(1).max(65535).default(465),
  smtpSecurity: z.enum(['tls', 'starttls']).default('tls'),
  smtpUsername: z.string().trim().max(255).optional(),
  password: z.string().min(1).max(500),
});

const imapCreateSchema = imapTestSchema.extend({
  providerPreset: presetEnum.optional(),
  displayName: z.string().trim().max(120).optional(),
  syncEnabled: z.boolean().optional(),
  syncTwoWay: z.boolean().optional(),
  initialSyncDays: z.number().int().min(0).max(3650).optional(),
  skipVerify: z.boolean().optional(),
});

const imapUpdateSchema = z.object({
  displayName: z.string().trim().max(120).optional(),
  imapHost: z.string().trim().min(1).max(255).optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  imapSecure: z.boolean().optional(),
  imapUsername: z.string().trim().min(1).max(255).optional(),
  smtpHost: z.string().trim().min(1).max(255).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpSecurity: z.enum(['tls', 'starttls']).optional(),
  smtpUsername: z.string().trim().min(1).max(255).optional(),
  password: z.string().min(1).max(500).optional(),
  syncEnabled: z.boolean().optional(),
  syncTwoWay: z.boolean().optional(),
  initialSyncDays: z.number().int().min(0).max(3650).optional(),
});

export const imap = new Hono<AppBindings>();

imap.get('/presets', (c) => c.json({ presets: IMAP_PRESET_LIST }));

imap.get('/accounts', async (c) => {
  const user = currentUser(c);
  return c.json(await listImapAccounts(c.env.DB, user));
});

imap.post('/test', requireAdmin, async (c) => {
  const input = await body(c, imapTestSchema);
  const runtime = getImapRuntime();
  if (!runtime) throw new HttpError(503, 'imap_unavailable', 'IMAP engine is only available in the Node.js / Docker server.');
  const result = await runtime.testConnection({
    email: input.email,
    imapHost: input.imapHost,
    imapPort: input.imapPort,
    imapSecure: input.imapSecure,
    imapUsername: input.imapUsername || input.email,
    smtpHost: input.smtpHost,
    smtpPort: input.smtpPort,
    smtpSecurity: input.smtpSecurity,
    smtpUsername: input.smtpUsername || input.email,
    password: input.password,
  });
  return c.json({ ok: true, ...result });
});

imap.post('/accounts', requireAdmin, async (c) => {
  const user = currentUser(c);
  const input = await body(c, imapCreateSchema);
  const preset: ImapPresetId = input.providerPreset && input.providerPreset in IMAP_PRESETS ? input.providerPreset : 'custom';

  let folderMap: ImapFolderMap = { inbox: 'INBOX' };
  const runtime = getImapRuntime();
  if (!input.skipVerify && runtime) {
    const tested = await runtime.testConnection({
      email: input.email,
      imapHost: input.imapHost,
      imapPort: input.imapPort,
      imapSecure: input.imapSecure,
      imapUsername: input.imapUsername || input.email,
      smtpHost: input.smtpHost,
      smtpPort: input.smtpPort,
      smtpSecurity: input.smtpSecurity,
      smtpUsername: input.smtpUsername || input.email,
      password: input.password,
    });
    folderMap = tested.folderMap;
  }

  const account = await createImapAccount(
    c.env,
    user,
    {
      ...input,
      providerPreset: preset,
      imapUsername: input.imapUsername || input.email,
      smtpUsername: input.smtpUsername || input.email,
    },
    folderMap,
  );
  return c.json(account, 201);
});

imap.patch('/accounts/:id', requireAdmin, async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  const patch = await body(c, imapUpdateSchema);
  const existing = await getImapAccount(c.env.DB, id, user);

  let folderMap: ImapFolderMap | undefined;
  const connChanged =
    patch.imapHost !== undefined ||
    patch.imapPort !== undefined ||
    patch.imapSecure !== undefined ||
    patch.imapUsername !== undefined ||
    patch.smtpHost !== undefined ||
    patch.smtpPort !== undefined ||
    patch.smtpSecurity !== undefined ||
    patch.smtpUsername !== undefined ||
    patch.password !== undefined;

  const runtime = getImapRuntime();
  if (connChanged && runtime) {
    const password = patch.password ?? (await decryptImapPassword(c.env, existing));
    const tested = await runtime.testConnection({
      email: existing.email,
      imapHost: patch.imapHost ?? existing.imap_host,
      imapPort: patch.imapPort ?? existing.imap_port,
      imapSecure: patch.imapSecure ?? !!existing.imap_secure,
      imapUsername: patch.imapUsername ?? existing.imap_username,
      smtpHost: patch.smtpHost ?? existing.smtp_host,
      smtpPort: patch.smtpPort ?? existing.smtp_port,
      smtpSecurity: patch.smtpSecurity ?? existing.smtp_security,
      smtpUsername: patch.smtpUsername ?? existing.smtp_username,
      password,
    });
    folderMap = tested.folderMap;
  }

  const updated = await updateImapAccount(c.env, user, id, patch, folderMap);
  return c.json(updated);
});

imap.delete('/accounts/:id', requireAdmin, async (c) => {
  await removeImapAccount(c.env, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

imap.post('/accounts/:id/sync', async (c) => {
  const user = currentUser(c);
  const id = intParam(c, 'id');
  await getImapAccount(c.env.DB, id, user);
  const runtime = getImapRuntime();
  if (!runtime) throw new HttpError(503, 'imap_unavailable', 'IMAP engine is not running.');
  void runtime.syncAccount(id);
  return c.json({ ok: true });
});

imap.post('/sync', async (c) => {
  const user = currentUser(c);
  const accounts = await listImapAccounts(c.env.DB, user);
  const runtime = getImapRuntime();
  if (!runtime) throw new HttpError(503, 'imap_unavailable', 'IMAP engine is not running.');
  for (const a of accounts) {
    if (a.syncEnabled) void runtime.syncAccount(a.id);
  }
  return c.json({ ok: true, count: accounts.filter((a) => a.syncEnabled).length });
});
