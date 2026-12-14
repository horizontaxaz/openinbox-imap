// First-run setup API. Every endpoint here stops working once the instance is claimed.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../types';
import { body } from '../lib/validate';
import { claimSchema, setupTokenSchema } from '../../shared/schemas';
import { isSetupComplete, loadSettings } from '../db/settings';
import { conflict, errorMessage, HttpError } from '../lib/errors';
import { safeEqual } from '../lib/crypto';
import { connectToken, keyState, setupStatus } from '../services/setup';
import { claimInstance, claimLocalInstance } from '../services/users';
import { inspectZone } from '../services/domains';
import { cfFromEnv } from '../cloudflare/client';
import { createSession } from '../auth/session';
import { assertNotLimited, clientIpKey, KEY_CHECK_PER_IP, recordFailure } from '../auth/rate-limit';
import { clientIp } from '../auth/middleware';
import { first } from '../db/db';

const localClaimSchema = z.object({
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(120),
  password: z.string().min(8).max(200),
  instanceName: z.string().trim().min(1).max(80).optional(),
});

export const setup = new Hono<AppBindings>();

setup.use('*', async (c, next) => {
  if (await isSetupComplete(c.env.DB)) throw conflict('This instance is already set up.', 'already_setup');
  return next();
});

setup.get('/status', async (c) => {
  if (c.env.SELF_HOSTED === '1' || !!c.env.DATA_DIR) {
    let dbCheck = { ok: true, message: 'SQLite database is ready.' };
    try {
      await first(c.env.DB, 'SELECT COUNT(*) AS n FROM users');
    } catch (e) {
      dbCheck = { ok: false, message: `Database error: ${errorMessage(e)}` };
    }
    const key = c.env.ENCRYPTION_KEY ?? '';
    const encryptionKey = !key
      ? { ok: false, state: 'missing' as const, message: 'ENCRYPTION_KEY is missing.' }
      : { ok: true, state: 'set' as const, message: 'Encryption key is ready (app passwords are encrypted with AES-256-GCM).' };
    return c.json({
      mode: 'self-hosted' as const,
      setupComplete: false,
      checks: { database: dbCheck, encryptionKey },
      permissions: [],
      zones: [],
    });
  }
  const status = await setupStatus(c.env, new URL(c.req.url).host, c.req.query('refresh') === '1');
  return c.json({ mode: 'cloudflare' as const, ...status });
});

setup.post('/claim-local', async (c) => {
  if (c.env.SELF_HOSTED !== '1' && !c.env.DATA_DIR) {
    throw new HttpError(400, 'not_self_hosted', 'Local setup is only available in self-hosted mode.');
  }
  const input = await body(c, localClaimSchema);
  const ip = clientIp(c);
  const origin = new URL(c.req.url).origin;
  const { userId, email } = await claimLocalInstance(c.env, input, origin, ip);
  await createSession(c, userId);
  return c.json({ ok: true, userId, email });
});

// Returns the generated recovery key (ENCRYPTION_KEY) when connecting the token created one. This
// is the only time it is shown.
setup.post('/token', async (c) => {
  const { token, newKey } = await body(c, setupTokenSchema);
  const { recoveryKey } = await connectToken(c.env, new URL(c.req.url).host, token, newKey);
  return c.json({ ok: true, recoveryKey });
});

setup.get('/zones/:zoneId', async (c) => {
  const settings = await loadSettings(c.env.DB, true);
  const cf = await cfFromEnv(c.env, settings);
  if (!cf) throw new HttpError(409, 'no_cf_token', 'Connect a Cloudflare token first.');
  return c.json(await inspectZone(cf, c.req.param('zoneId'), settings.cfWorkerName));
});

setup.post('/claim', async (c) => {
  const input = await body(c, claimSchema);
  const ip = clientIp(c);
  await assertNotLimited(c.env.DB, clientIpKey('setup', ip), KEY_CHECK_PER_IP);
  const settings = await loadSettings(c.env.DB, true);
  const state = await keyState(c.env, settings);
  if (state === 'missing') throw new HttpError(409, 'no_key', 'Connect Cloudflare first: that creates your recovery key.');
  if (state === 'activating') throw new HttpError(409, 'key_pending', 'The recovery key is still being saved to the Worker. Try again in a few seconds.');
  if (!(await safeEqual(input.setupKey.trim(), c.env.ENCRYPTION_KEY ?? ''))) {
    await recordFailure(c.env.DB, clientIpKey('setup', ip), KEY_CHECK_PER_IP);
    throw new HttpError(403, 'bad_setup_key', state === 'generated' ? 'That is not the recovery key shown during setup.' : 'That is not the ENCRYPTION_KEY of this deployment.');
  }
  if (!settings.cfWorkerName) throw new HttpError(409, 'worker_unknown', 'Finish the checks above first.');
  const cf = await cfFromEnv(c.env, settings);
  if (!cf) throw new HttpError(409, 'no_cf_token', 'Connect a Cloudflare token first.');
  const inspection = await inspectZone(cf, input.zoneId, settings.cfWorkerName);
  if (inspection.mxState === 'other' && !input.replaceMx) {
    throw new HttpError(409, 'mx_conflict', `${inspection.name} already receives mail elsewhere. Confirm that OpenInbox should take over its mail.`, {
      mx: inspection.mx,
    });
  }
  const origin = new URL(c.req.url).origin;
  const { userId, domainId } = await claimInstance(c.env, cf, input, origin, ip);
  await createSession(c, userId);
  return c.json({ ok: true, domainId });
});
