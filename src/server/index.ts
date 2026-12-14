// Self-hosted Node.js server for OpenInbox IMAP Edition.
// Serves the built React SPA (dist/client), mounts OpenInbox's Hono API at /api/*,
// opens local SQLite (with FTS5 + WAL), runs ImapFlow sync + IDLE, and runs background jobs.
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { Env } from '../worker/env';
import { app as apiApp } from '../worker/app';
import { ensureMigrated } from '../worker/db/migrate';
import { handleScheduled } from '../worker/cron';
import { log, logError } from '../worker/lib/log';
import { openSqliteD1 } from './sqlite-d1';
import { ImapSyncManager } from './imap-engine';

// Define __APP_VERSION__ when running directly in Node outside Vite bundle.
const pkgVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
})();
(globalThis as Record<string, unknown>).__APP_VERSION__ = pkgVersion;

function resolveEncryptionKey(dataDir: string): string {
  const fromEnv = process.env.ENCRYPTION_KEY?.trim();
  if (fromEnv) return fromEnv;
  const keyFile = join(dataDir, '.encryption_key');
  if (existsSync(keyFile)) {
    const existing = readFileSync(keyFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const generated = randomBytes(32).toString('hex');
  writeFileSync(keyFile, `${generated}\n`, { mode: 0o600 });
  try {
    chmodSync(keyFile, 0o600);
  } catch {
    // ignore on filesystems that don't support chmod
  }
  log('server.encryption_key_generated', { path: keyFile });
  return generated;
}

export async function createServer() {
  const dataDir = resolve(process.env.DATA_DIR || './data');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'blobs'), { recursive: true });

  const dbPath = process.env.SQLITE_PATH || join(dataDir, 'openinbox.db');
  const db = openSqliteD1(dbPath);
  const encryptionKey = resolveEncryptionKey(dataDir);

  const env: Env = {
    DB: db,
    DATA_DIR: dataDir,
    SELF_HOSTED: '1',
    ENCRYPTION_KEY: encryptionKey,
    ENCRYPTION_KEY_PREVIOUS: process.env.ENCRYPTION_KEY_PREVIOUS || undefined,
  };

  await ensureMigrated(db);
  log('server.db_ready', { dbPath });

  const imapManager = new ImapSyncManager(env);
  await imapManager.start();

  // Background scheduler for scheduled sends, snoozed threads, and daily maintenance.
  const minuteTimer = setInterval(() => {
    const now = Date.now();
    void handleScheduled({ cron: '* * * * *', scheduledTime: now } as ScheduledController, env).catch((e) =>
      logError('cron.minute_failed', e),
    );
  }, 60_000);

  let lastDaily = '';
  const dailyTimer = setInterval(() => {
    const d = new Date();
    const dayKey = d.toISOString().slice(0, 10);
    if (d.getUTCHours() === 3 && d.getUTCMinutes() >= 17 && lastDaily !== dayKey) {
      lastDaily = dayKey;
      void handleScheduled({ cron: '17 3 * * *', scheduledTime: d.getTime() } as ScheduledController, env).catch((e) =>
        logError('cron.daily_failed', e),
      );
    }
  }, 60_000);

  const staticRoot = resolve(process.env.STATIC_DIR || 'dist/client');
  const indexHtmlPath = join(staticRoot, 'index.html');
  const root = new Hono();

  // Pass /api/* to OpenInbox's Hono API with Node-compatible ExecutionContext stub.
  root.all('/api/*', (c) => {
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        void promise.catch((e) => logError('server.waitUntil', e));
      },
      passThroughOnException() {
        // no-op
      },
      props: {},
    } as unknown as ExecutionContext;
    return apiApp.fetch(c.req.raw, env, ctx);
  });

  if (existsSync(staticRoot)) {
    root.use('/*', serveStatic({ root: staticRoot }));
    root.get('*', (c) => {
      if (existsSync(indexHtmlPath)) {
        return c.html(readFileSync(indexHtmlPath, 'utf8'));
      }
      return c.text('OpenInbox frontend not built yet. Run `npm run build:web`.', 404);
    });
  } else {
    root.get('/', (c) => c.text('OpenInbox IMAP API server is running. Build frontend with `npm run build:web`.'));
  }

  return {
    root,
    env,
    db,
    imapManager,
    async shutdown() {
      clearInterval(minuteTimer);
      clearInterval(dailyTimer);
      await imapManager.stop();
      db.close();
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  createServer()
    .then(({ root, shutdown }) => {
      const server = serve({ fetch: root.fetch, port, hostname: host }, (info) => {
        log('server.listening', { host, port: info.port, version: pkgVersion });
      });

      const stop = async (signal: string) => {
        log('server.shutting_down', { signal });
        server.close();
        await shutdown();
        process.exit(0);
      };
      process.on('SIGINT', () => void stop('SIGINT'));
      process.on('SIGTERM', () => void stop('SIGTERM'));
    })
    .catch((e) => {
      logError('server.fatal', e);
      process.exit(1);
    });
}
