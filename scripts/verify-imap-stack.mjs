// End-to-end verification for OpenInbox IMAP Edition (SQLite + FTS5 + LocalBlobStore + API + Two-way Sync Queue).
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../dist/server/index.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'openinbox-imap-test-'));
process.env.DATA_DIR = tmpDir;
process.env.SELF_HOSTED = '1';
process.env.STATIC_DIR = join(process.cwd(), 'dist/client');

const srv = await createServer();
let cookies = new Map();

function applySetCookies(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const header of list) {
    const [pair] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (v) cookies.set(k, v);
      else cookies.delete(k);
    }
  }
}

async function req(path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (cookies.size) {
    headers.set('cookie', [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
  }
  if (opts.method && !['GET', 'HEAD', 'OPTIONS'].includes(opts.method)) {
    headers.set('origin', 'http://localhost:3000');
    const csrf = cookies.get('oi_csrf');
    if (csrf) headers.set('x-csrf-token', csrf);
    if (opts.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  }
  const request = new Request(`http://localhost:3000${path}`, { ...opts, headers });
  const res = await srv.root.fetch(request);
  applySetCookies(res);
  return res;
}

try {
  // 1. Health & SPA root
  const healthRes = await req('/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);

  const indexRes = await req('/');
  assert.equal(indexRes.status, 200);
  const html = await indexRes.text();
  assert.ok(html.includes('<div id="root">'), 'SPA index.html should be served at /');

  // 2. Session & self-hosted setup status
  const sessRes = await req('/api/auth/session');
  assert.equal(sessRes.status, 200);
  const sess = await sessRes.json();
  assert.equal(sess.setupComplete, false);
  assert.equal(sess.selfHosted, true);
  assert.equal(sess.storageMode, 'r2');
  assert.ok(cookies.get('oi_csrf'), 'CSRF cookie must be issued');

  const statusRes = await req('/api/setup/status');
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.mode, 'self-hosted');
  assert.equal(status.checks.database.ok, true);
  assert.equal(status.checks.encryptionKey.ok, true);

  // 3. Claim self-hosted instance (no Cloudflare token!)
  const claimRes = await req('/api/setup/claim-local', {
    method: 'POST',
    body: JSON.stringify({
      instanceName: 'My Personal Inbox',
      displayName: 'Alex Rivera',
      email: 'alex@example.com',
      password: 'SuperSecurePassword123!',
    }),
  });
  assert.equal(claimRes.status, 200, `claim-local failed: ${claimRes.status}`);
  assert.ok(cookies.get('oi_session'), 'Session cookie should be set after claim');

  // 4. Verify presets
  const presetsRes = await req('/api/imap/presets');
  assert.equal(presetsRes.status, 200);
  const { presets } = await presetsRes.json();
  const ids = presets.map((p) => p.id);
  for (const id of ['icloud', 'yahoo', 'aol', 'gmail', 'fastmail', 'custom']) {
    assert.ok(ids.includes(id), `Missing preset: ${id}`);
  }

  // 5. Connect iCloud + Yahoo + AOL accounts (skipVerify for offline test)
  const addAccount = async (payload) => {
    const r = await req('/api/imap/accounts', { method: 'POST', body: JSON.stringify({ ...payload, skipVerify: true, syncEnabled: false }) });
    assert.equal(r.status, 201, `addAccount failed: ${await r.clone().text()}`);
    return r.json();
  };

  const icloud = await addAccount({
    providerPreset: 'icloud',
    email: 'alex@icloud.com',
    displayName: 'Alex iCloud',
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    smtpSecurity: 'starttls',
    password: 'icloud-app-secret-password',
  });
  const yahoo = await addAccount({
    providerPreset: 'yahoo',
    email: 'alex@yahoo.com',
    displayName: 'Alex Yahoo',
    imapHost: 'imap.mail.yahoo.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.mail.yahoo.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    password: 'yahoo-app-secret-password',
  });
  const aol = await addAccount({
    providerPreset: 'aol',
    email: 'alex@aol.com',
    displayName: 'Alex AOL',
    imapHost: 'imap.aol.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.aol.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    password: 'aol-app-secret-password',
  });

  // Verify app passwords are encrypted at rest in SQLite
  const rawDbText = readFileSync(join(tmpDir, 'openinbox.db'), 'latin1');
  assert.ok(!rawDbText.includes('icloud-app-secret-password'), 'Plaintext iCloud password must NOT be stored in SQLite');
  assert.ok(!rawDbText.includes('yahoo-app-secret-password'), 'Plaintext Yahoo password must NOT be stored in SQLite');

  const boxesRes = await req('/api/mailboxes');
  assert.equal(boxesRes.status, 200);
  const boxes = await boxesRes.json();
  assert.equal(boxes.length, 3, 'All 3 IMAP mailboxes should appear in OpenInbox');

  // 6. Simulate synced IMAP message + verify Unified Inbox, FTS5 Search, and Two-Way Outbox
  const rawEml = [
    'From: Apple Billing <billing@apple.com>',
    'To: Alex iCloud <alex@icloud.com>',
    'Subject: Your iCloud+ Storage Receipt',
    'Date: Mon, 14 Dec 2026 12:00:00 +0000',
    'Message-ID: <receipt-999@apple.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'Thank you for renewing your iCloud+ 2TB storage plan. Invoice #INV-4242.',
  ].join('\r\n');

  // Import via OpenInbox's own /api/mailboxes/:id/import endpoint AND test imap_messages outbox linkage
  const importRes = await req(`/api/mailboxes/${icloud.mailboxId}/import?folder=inbox`, {
    method: 'POST',
    headers: { 'content-type': 'message/rfc822' },
    body: rawEml,
  });
  assert.equal(importRes.status, 200, `Import failed: ${await importRes.clone().text()}`);
  const imported = await importRes.json();
  assert.equal(imported.status, 'delivered');

  // Attach an imap_messages UID row and enable sync_enabled + sync_two_way to test outbox enqueueing
  await srv.env.DB.prepare('UPDATE imap_accounts SET sync_enabled = 1, sync_two_way = 1 WHERE id = ?').bind(icloud.id).run();
  await srv.env.DB.prepare(
    'INSERT INTO imap_messages (message_id, account_id, remote_path, uid, uid_validity, flags) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(imported.messageId, icloud.id, 'INBOX', 101, 555, '[]')
    .run();

  // Check Unified Inbox lists the thread with reply/forward flags
  const unifiedRes = await req('/api/threads?mailbox=all&view=inbox');
  assert.equal(unifiedRes.status, 200);
  const { threads } = await unifiedRes.json();
  assert.equal(threads.length, 1);
  assert.equal(threads[0].subject, 'Your iCloud+ Storage Receipt');
  assert.equal(threads[0].hasReplied, false);
  assert.equal(threads[0].hasForwarded, false);

  // Verify forward draft persists forwarded_message_id and thread/message flags surface through /api/threads/:id
  const fwdDraftRes = await req('/api/drafts', {
    method: 'POST',
    body: JSON.stringify({
      mailboxId: icloud.mailboxId,
      from: 'alex@icloud.com',
      to: [{ name: 'Colleague', address: 'colleague@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Fwd: Your iCloud+ Storage Receipt',
      html: '<p>FYI</p>',
      forwardedMessageId: imported.messageId,
    }),
  });
  assert.equal(fwdDraftRes.status, 200, `Forward draft failed: ${await fwdDraftRes.clone().text()}`);
  const fwdDraft = await fwdDraftRes.json();
  const fwdRow = await srv.env.DB.prepare('SELECT forwarded_message_id FROM messages WHERE id = ?').bind(fwdDraft.id).first();
  assert.equal(fwdRow.forwarded_message_id, imported.messageId, 'Forward draft should persist forwarded_message_id');
  await req(`/api/drafts/${fwdDraft.id}`, { method: 'DELETE' });

  // Verify inbound/synced reply/forward flags surface on thread list and thread detail
  await srv.env.DB.prepare('UPDATE messages SET is_replied = 1, is_forwarded = 1 WHERE id = ?').bind(imported.messageId).run();
  await srv.env.DB.prepare('UPDATE threads SET has_replied = 1, has_forwarded = 1 WHERE id = ?').bind(threads[0].id).run();
  const detailRes = await req(`/api/threads/${threads[0].id}`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.thread.hasReplied, true);
  assert.equal(detail.thread.hasForwarded, true);
  assert.equal(detail.messages[0].isReplied, true);
  assert.equal(detail.messages[0].isForwarded, true);

  // Check SQLite FTS5 search finds "INV-4242"
  const searchRes = await req('/api/search?mailbox=all&q=INV-4242');
  assert.equal(searchRes.status, 200);
  const searchHits = await searchRes.json();
  assert.equal(searchHits.threads.length, 1, 'FTS5 search must match synced message body');

  // Perform two-way actions: star + archive -> verify outbox jobs queued
  const starRes = await req('/api/threads/actions', {
    method: 'POST',
    body: JSON.stringify({ threadIds: [threads[0].id], action: 'star' }),
  });
  assert.equal(starRes.status, 200);

  const archiveRes = await req('/api/threads/actions', {
    method: 'POST',
    body: JSON.stringify({ threadIds: [threads[0].id], action: 'archive' }),
  });
  assert.equal(archiveRes.status, 200);

  const outbox = await srv.env.DB.prepare('SELECT action, payload FROM imap_sync_queue WHERE account_id = ? ORDER BY id').bind(icloud.id).all();
  const actions = outbox.results.map((r) => r.action);
  assert.deepEqual(actions, ['star', 'move'], 'Star and archive should enqueue two-way IMAP sync jobs');

  // Test draft upload stored on local filesystem (/data/blobs)
  const uploadRes = await req('/api/uploads', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-filename': 'hello.txt' },
    body: 'Attachment test payload',
  });
  assert.equal(uploadRes.status, 200, `Upload failed: ${await uploadRes.clone().text()}`);
  const uploaded = await uploadRes.json();
  assert.equal(uploaded.filename, 'hello.txt');

  // Test inline image paste workflow: upload PNG -> preview via GET /api/uploads/:id -> saveDraft converts to cid: + data:image URI conversion
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const tinyPngBytes = Buffer.from(tinyPngB64, 'base64');
  const imgUpRes = await req('/api/uploads', {
    method: 'POST',
    headers: { 'content-type': 'image/png', 'x-filename': 'screenshot.png' },
    body: tinyPngBytes,
  });
  assert.equal(imgUpRes.status, 200, `Inline image upload failed: ${await imgUpRes.clone().text()}`);
  const imgUp = await imgUpRes.json();

  const previewRes = await req(`/api/uploads/${imgUp.id}`);
  assert.equal(previewRes.status, 200, 'Inline image upload preview must return 200');
  assert.equal(previewRes.headers.get('content-type'), 'image/png');
  const previewBuf = Buffer.from(await previewRes.arrayBuffer());
  assert.equal(previewBuf.byteLength, tinyPngBytes.byteLength);

  const inlineDraftRes = await req('/api/drafts', {
    method: 'POST',
    body: JSON.stringify({
      mailboxId: icloud.mailboxId,
      from: 'alex@icloud.com',
      to: [{ name: 'Bob', address: 'bob@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Screenshot inline test',
      html: `<p>See screenshot:</p><p><img src="/api/uploads/${imgUp.id}" alt="screenshot.png"></p><p><img src="data:image/png;base64,${tinyPngB64}" alt="pasted"></p>`,
    }),
  });
  assert.equal(inlineDraftRes.status, 200, `Inline draft save failed: ${await inlineDraftRes.clone().text()}`);
  const inlineDraft = await inlineDraftRes.json();
  assert.equal(inlineDraft.attachments.length, 0, 'Inline images must not appear as regular file attachment chips');
  assert.equal(inlineDraft.inlineAttachments.length, 2, 'Both uploaded and data-URI inline images should become CID inline attachments');

  const inlineThreadRes = await req(`/api/threads/${inlineDraft.threadId}`);
  assert.equal(inlineThreadRes.status, 200);
  const inlineThread = await inlineThreadRes.json();
  const savedHtml = inlineThread.messages[0].html;
  assert.ok(!savedHtml.includes('/api/uploads/'), 'Stored draft HTML must rewrite /api/uploads/ to cid:');
  assert.ok(!savedHtml.includes('data:image/png'), 'Stored draft HTML must rewrite data:image to cid:');
  for (const inl of inlineDraft.inlineAttachments) {
    assert.ok(savedHtml.includes(`cid:${inl.contentId}`), `Stored draft HTML should reference cid:${inl.contentId}`);
    const attImgRes = await req(`/api/attachments/${inl.id}?inline=1`);
    assert.equal(attImgRes.status, 200, 'Inline CID attachment must be previewable via /api/attachments/:id?inline=1');
    assert.equal(attImgRes.headers.get('content-type'), 'image/png');
  }

  // Re-save draft keeping only the first inline image via /api/attachments/:id?inline=1 -> second one gets cleaned up
  const kept = inlineDraft.inlineAttachments[0];
  const resavedRes = await req(`/api/drafts/${inlineDraft.id}`, {
    method: 'PUT',
    body: JSON.stringify({
      mailboxId: icloud.mailboxId,
      from: 'alex@icloud.com',
      to: [{ name: 'Bob', address: 'bob@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Screenshot inline test',
      html: `<p>Updated:</p><p><img src="/api/attachments/${kept.id}?inline=1" alt="screenshot.png"></p>`,
    }),
  });
  assert.equal(resavedRes.status, 200);
  const resaved = await resavedRes.json();
  assert.equal(resaved.inlineAttachments.length, 1, 'Removed inline image should be pruned on re-save');
  assert.equal(resaved.inlineAttachments[0].id, kept.id);
  await req(`/api/drafts/${inlineDraft.id}`, { method: 'DELETE' });

  // 7. Create a member user assigned ONLY to Yahoo (read-only) and verify access isolation
  const createUserRes = await req('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Jane Member',
      email: 'jane@example.com',
      role: 'member',
      password: 'JanePassword123!',
      mustChangePassword: false,
      mailboxAccess: [{ mailboxId: yahoo.mailboxId, canSend: false }],
    }),
  });
  assert.equal(createUserRes.status, 200, `createUser failed: ${await createUserRes.clone().text()}`);
  const createdUser = await createUserRes.json();

  // Admin sees Jane assigned on /api/imap/accounts
  const adminAccountsRes = await req('/api/imap/accounts');
  assert.equal(adminAccountsRes.status, 200);
  const adminAccounts = await adminAccountsRes.json();
  const yahooAcc = adminAccounts.find((a) => a.id === yahoo.id);
  assert.ok(yahooAcc.members.some((m) => m.userId === createdUser.id && m.canSend === false), 'Admin should see Jane assigned read-only to Yahoo');

  // Reassign Yahoo exclusively to Jane (removing admin from mailbox_members) and verify admin still sees it in /api/imap/accounts
  const membersRes = await req(`/api/admin/mailboxes/${yahoo.mailboxId}/members`, {
    method: 'PUT',
    body: JSON.stringify({ members: [{ userId: createdUser.id, canSend: true }] }),
  });
  assert.equal(membersRes.status, 200);
  const adminAfterUnassign = await (await req('/api/imap/accounts')).json();
  assert.equal(adminAfterUnassign.length, 3, 'Admin should still see all 3 IMAP accounts even when not a member of Yahoo');

  // Sign in as Jane in a separate cookie jar and verify strict mailbox isolation & role checks
  const savedAdminCookies = cookies;
  cookies = new Map();
  await req('/api/auth/session');
  const janeLogin = await req('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'jane@example.com', password: 'JanePassword123!' }),
  });
  assert.equal(janeLogin.status, 200, `Jane login failed: ${await janeLogin.clone().text()}`);

  const janeBoxes = await (await req('/api/mailboxes')).json();
  assert.equal(janeBoxes.length, 1, 'Jane should only see her 1 assigned mailbox');
  assert.equal(janeBoxes[0].address, 'alex@yahoo.com');
  assert.equal(janeBoxes[0].canSend, true);

  const janeImapAccs = await (await req('/api/imap/accounts')).json();
  assert.equal(janeImapAccs.length, 1, 'Jane should only see her assigned IMAP account');

  const janeAdminCheck = await req('/api/admin/users');
  assert.equal(janeAdminCheck.status, 403, 'Members must not access admin user management');

  const janeAddImap = await req('/api/imap/accounts', {
    method: 'POST',
    body: JSON.stringify({ email: 'x@aol.com', imapHost: 'imap.aol.com', smtpHost: 'smtp.aol.com', password: 'p', skipVerify: true }),
  });
  assert.equal(janeAddImap.status, 403, 'Members must not add/edit global IMAP accounts');

  // 8. AI Reply Assistant (Gemini, Anthropic, OpenAI, Z.AI GLM, OpenAI-compatible + ThunderAI custom prompts)
  const seenRequests = [];
  const mockAiServer = createHttpServer((mreq, mres) => {
    const chunks = [];
    mreq.on('data', (c) => chunks.push(c));
    mreq.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = raw ? JSON.parse(raw) : null;
      seenRequests.push({ url: mreq.url, method: mreq.method, headers: mreq.headers, body: parsed });

      mres.setHeader('content-type', 'application/json');
      if (mreq.url === '/zai/models') {
        mres.end(JSON.stringify({ data: [{ id: 'glm-4.7' }, { id: 'glm-4.7-flash' }] }));
        return;
      }
      if (mreq.url?.startsWith('/gemini/models?')) {
        assert.equal(mreq.headers['x-goog-api-key'], 'gemini-super-secret-key');
        mres.end(
          JSON.stringify({
            models: [
              { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
              { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
        );
        return;
      }
      if (mreq.url?.startsWith('/anthropic/models')) {
        assert.equal(mreq.headers['x-api-key'], 'anthropic-super-secret-key');
        assert.equal(mreq.headers['anthropic-version'], '2023-06-01');
        mres.end(
          JSON.stringify({
            data: [
              { id: 'claude-sonnet-4-5-20250929', display_name: 'Claude Sonnet 4.5' },
              { id: 'claude-haiku-4-5-20251001', display_name: 'Claude Haiku 4.5' },
            ],
          }),
        );
        return;
      }
      if (mreq.url === '/zai/chat/completions') {
        assert.equal(mreq.headers.authorization, 'Bearer zai-super-secret-key');
        const userMsg = parsed.messages.find((m) => m.role === 'user')?.content ?? '';
        mres.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `<think>drafting concise billing reply</think>Hi Apple Billing,\n\nThanks for the receipt! [${userMsg.includes('INV-4242') ? 'context-ok' : 'missing-context'}] [${userMsg.includes('Request PDF copy') ? 'input-ok' : 'missing-input'}]`,
                },
              },
            ],
          }),
        );
        return;
      }
      if (mreq.url?.startsWith('/gemini/models/gemini-2.5-flash:generateContent')) {
        assert.equal(mreq.headers['x-goog-api-key'], 'gemini-super-secret-key');
        mres.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ thought: true, text: 'internal thought' }, { text: 'Gemini reply ready!' }] } }],
          }),
        );
        return;
      }
      if (mreq.url === '/openai-strict/chat/completions') {
        assert.equal(mreq.headers.authorization, 'Bearer openai-super-secret-key');
        if ('max_tokens' in parsed) {
          mres.statusCode = 400;
          mres.end(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } }));
          return;
        }
        if ('temperature' in parsed) {
          mres.statusCode = 400;
          mres.end(JSON.stringify({ error: { message: "Unsupported value: 'temperature' does not support this value." } }));
          return;
        }
        mres.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
        return;
      }
      if (mreq.url === '/anthropic/messages') {
        assert.equal(mreq.headers['x-api-key'], 'anthropic-super-secret-key');
        assert.equal(mreq.headers['anthropic-version'], '2023-06-01');
        if ('temperature' in parsed) {
          mres.statusCode = 400;
          mres.end(JSON.stringify({ error: { message: '`temperature` is deprecated for this model.' } }));
          return;
        }
        mres.end(JSON.stringify({ content: [{ type: 'text', text: 'Claude reply ready!' }] }));
        return;
      }
      mres.statusCode = 404;
      mres.end(JSON.stringify({ error: { message: `Unhandled mock path ${mreq.url}` } }));
    });
  });

  await new Promise((resolve) => mockAiServer.listen(0, '127.0.0.1', resolve));
  const aiPort = mockAiServer.address().port;
  const mockBase = `http://127.0.0.1:${aiPort}`;

  try {
    // 8a. Presets include all 5 required provider types
    const aiPresetsRes = await req('/api/ai/presets');
    assert.equal(aiPresetsRes.status, 200);
    const aiPresets = await aiPresetsRes.json();
    const aiTypes = aiPresets.providers.map((p) => p.id);
    for (const t of ['gemini', 'anthropic', 'openai', 'zai', 'openai_compatible']) {
      assert.ok(aiTypes.includes(t), `Missing AI provider preset: ${t}`);
    }

    // 8b. Member cannot configure global AI providers
    const janeAddAiProvider = await req('/api/ai/providers', {
      method: 'POST',
      body: JSON.stringify({ name: 'Unauthorized', type: 'zai', model: 'glm-4.7', apiKey: 'nope' }),
    });
    assert.equal(janeAddAiProvider.status, 403, 'Members must not create AI providers');

    // Switch back to admin to probe live models from Z.AI, Gemini, and Anthropic APIs
    cookies = savedAdminCookies;

    const zaiModelsRes = await req('/api/ai/providers/models', {
      method: 'POST',
      body: JSON.stringify({ type: 'zai', baseUrl: `${mockBase}/zai`, apiKey: 'zai-super-secret-key' }),
    });
    assert.equal(zaiModelsRes.status, 200);
    const zaiModels = await zaiModelsRes.json();
    assert.deepEqual(zaiModels.models, ['glm-4.7', 'glm-4.7-flash']);

    const geminiModelsRes = await req('/api/ai/providers/models', {
      method: 'POST',
      body: JSON.stringify({ type: 'gemini', baseUrl: `${mockBase}/gemini`, apiKey: 'gemini-super-secret-key' }),
    });
    assert.equal(geminiModelsRes.status, 200, `Gemini models probe failed: ${await geminiModelsRes.clone().text()}`);
    const geminiModels = await geminiModelsRes.json();
    assert.deepEqual(geminiModels.models, ['gemini-2.5-flash', 'gemini-2.0-flash'], 'Gemini probe should strip models/, filter embeddings, and order newest first');
    assert.equal(geminiModels.items[0].label, 'Gemini 2.5 Flash');

    const anthropicModelsRes = await req('/api/ai/providers/models', {
      method: 'POST',
      body: JSON.stringify({ type: 'anthropic', baseUrl: `${mockBase}/anthropic`, apiKey: 'anthropic-super-secret-key' }),
    });
    assert.equal(anthropicModelsRes.status, 200, `Anthropic models probe failed: ${await anthropicModelsRes.clone().text()}`);
    const anthropicModels = await anthropicModelsRes.json();
    assert.deepEqual(anthropicModels.models, ['claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001']);
    assert.equal(anthropicModels.items[0].label, 'Claude Sonnet 4.5');

    const createAiProvider = async (payload) => {
      const r = await req('/api/ai/providers', { method: 'POST', body: JSON.stringify(payload) });
      assert.equal(r.status, 201, `createAiProvider failed: ${await r.clone().text()}`);
      return r.json();
    };

    const zaiProvider = await createAiProvider({
      name: 'Z.AI GLM',
      type: 'zai',
      baseUrl: `${mockBase}/zai`,
      model: 'glm-4.7',
      apiKey: 'zai-super-secret-key',
      isDefault: true,
    });
    const geminiProvider = await createAiProvider({
      name: 'Google Gemini',
      type: 'gemini',
      baseUrl: `${mockBase}/gemini`,
      model: 'gemini-2.5-flash',
      apiKey: 'gemini-super-secret-key',
    });
    const anthropicProvider = await createAiProvider({
      name: 'Anthropic Claude',
      type: 'anthropic',
      baseUrl: `${mockBase}/anthropic`,
      model: 'claude-sonnet-4-5',
      apiKey: 'anthropic-super-secret-key',
    });

    // Verify AI API keys are encrypted at rest in SQLite
    const dbAfterAi = readFileSync(join(tmpDir, 'openinbox.db'), 'latin1');
    assert.ok(!dbAfterAi.includes('zai-super-secret-key'), 'Plaintext Z.AI API key must NOT be stored in SQLite');
    assert.ok(!dbAfterAi.includes('gemini-super-secret-key'), 'Plaintext Gemini API key must NOT be stored in SQLite');
    assert.ok(!dbAfterAi.includes('anthropic-super-secret-key'), 'Plaintext Anthropic API key must NOT be stored in SQLite');

    // 8c. Starter prompts seeded on first list + create a ThunderAI-style custom prompt
    const seededPromptsRes = await req('/api/ai/prompts');
    assert.equal(seededPromptsRes.status, 200);
    const seededPrompts = await seededPromptsRes.json();
    assert.ok(seededPrompts.length >= 5, 'Default starter AI prompts should be seeded');

    const customPromptRes = await req('/api/ai/prompts', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Billing Follow-up',
        description: 'Tailor a billing reply with custom placeholders',
        promptTemplate: 'Reply to {{sender}} regarding {{subject}}.\nNote: {{instructions}}\nEmail:\n{{email_body}}',
        scope: 'reply',
        askInput: true,
        inputLabel: 'Billing note',
        shared: true,
      }),
    });
    assert.equal(customPromptRes.status, 201, `createAiPrompt failed: ${await customPromptRes.clone().text()}`);
    const customPrompt = await customPromptRes.json();
    assert.equal(customPrompt.shared, true);

    // 8d. Generate AI reply via Z.AI GLM (verifies placeholder rendering, message context, and <think> tag stripping)
    const genZaiRes = await req('/api/ai/generate', {
      method: 'POST',
      body: JSON.stringify({
        promptId: customPrompt.id,
        replyToMessageId: imported.messageId,
        additionalInput: 'Request PDF copy',
      }),
    });
    assert.equal(genZaiRes.status, 200, `Z.AI generate failed: ${await genZaiRes.clone().text()}`);
    const genZai = await genZaiRes.json();
    assert.equal(genZai.providerName, 'Z.AI GLM');
    assert.ok(!genZai.text.includes('<think>'), '<think> reasoning tags must be stripped');
    assert.ok(genZai.text.includes('[context-ok]'), 'Original email body context must be injected');
    assert.ok(genZai.text.includes('[input-ok]'), 'Additional instructions must be injected');

    // 8e. Generate via Gemini and Anthropic overrides
    const genGeminiRes = await req('/api/ai/generate', {
      method: 'POST',
      body: JSON.stringify({ providerId: geminiProvider.id, customPrompt: 'Say hello warmly' }),
    });
    assert.equal(genGeminiRes.status, 200, `Gemini generate failed: ${await genGeminiRes.clone().text()}`);
    const genGemini = await genGeminiRes.json();
    assert.equal(genGemini.text, 'Gemini reply ready!');

    const genAnthropicRes = await req('/api/ai/generate', {
      method: 'POST',
      body: JSON.stringify({ providerId: anthropicProvider.id, customPrompt: 'Say hello concisely' }),
    });
    assert.equal(genAnthropicRes.status, 200, `Anthropic generate failed: ${await genAnthropicRes.clone().text()}`);
    const genAnthropic = await genAnthropicRes.json();
    assert.equal(genAnthropic.text, 'Claude reply ready!');

    // Verify /api/ai/providers/test on strict OpenAI gpt-5 (requires max_completion_tokens & no temperature)
    const testOpenAiRes = await req('/api/ai/providers/test', {
      method: 'POST',
      body: JSON.stringify({
        type: 'openai',
        baseUrl: `${mockBase}/openai-strict`,
        model: 'gpt-5',
        apiKey: 'openai-super-secret-key',
      }),
    });
    assert.equal(testOpenAiRes.status, 200);
    const testOpenAi = await testOpenAiRes.json();
    assert.equal(testOpenAi.ok, true, `Strict OpenAI gpt-5 test failed: ${testOpenAi.error}`);

    // Verify /api/ai/providers/test returns structured HTTP 200 { ok: false, error } on upstream errors (never 502)
    const testFailRes = await req('/api/ai/providers/test', {
      method: 'POST',
      body: JSON.stringify({
        type: 'openai_compatible',
        baseUrl: `${mockBase}/nonexistent`,
        model: 'bad-model',
      }),
    });
    assert.equal(testFailRes.status, 200, 'Provider test failure should return HTTP 200 with structured error so proxies never mask it as 502');
    const testFail = await testFailRes.json();
    assert.equal(testFail.ok, false);
    assert.ok(testFail.error && testFail.error.includes('404'), `Expected detailed error message, got: ${testFail.error}`);

    // 8f. Verify Jane (member) can see shared prompts, create her own personal prompt, and is blocked from reading admin's unassigned iCloud message via AI generate
    cookies = new Map();
    await req('/api/auth/session');
    await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'jane@example.com', password: 'JanePassword123!' }) });

    const janePrompts = await (await req('/api/ai/prompts')).json();
    assert.ok(janePrompts.some((p) => p.id === customPrompt.id && p.shared && !p.canEdit), 'Member should see shared prompt as read-only');

    const janeOwnPromptRes = await req('/api/ai/prompts', {
      method: 'POST',
      body: JSON.stringify({ name: 'Jane Short Reply', promptTemplate: 'Keep it brief.' }),
    });
    assert.equal(janeOwnPromptRes.status, 201);

    const janeUnauthorizedMsg = await req('/api/ai/generate', {
      method: 'POST',
      body: JSON.stringify({ customPrompt: 'Summarize', replyToMessageId: imported.messageId }),
    });
    assert.equal(janeUnauthorizedMsg.status, 404, 'Member must not pass another mailbox messageId into AI generate');

    // Restore admin cookies & clean up providers
    cookies = savedAdminCookies;
    for (const p of [zaiProvider, geminiProvider, anthropicProvider]) {
      const delP = await req(`/api/ai/providers/${p.id}`, { method: 'DELETE' });
      assert.equal(delP.status, 200);
    }
  } finally {
    await new Promise((resolve) => mockAiServer.close(resolve));
  }

  // Clean up test accounts via API
  for (const acc of [icloud, yahoo, aol]) {
    const delRes = await req(`/api/imap/accounts/${acc.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  }

  console.log('ALL E2E CHECKS PASSED:', {
    health: health.ok,
    presets: ids.length,
    accountsTested: 3,
    fts5Search: true,
    twoWayQueue: actions,
    localUploads: true,
    multiUserIsolation: true,
    aiAssistant: {
      providersTested: ['zai', 'gemini', 'anthropic'],
      mockCalls: seenRequests.length,
      customPromptsAndIsolation: true,
    },
  });
} finally {
  await srv.shutdown();
  rmSync(tmpDir, { recursive: true, force: true });
}
