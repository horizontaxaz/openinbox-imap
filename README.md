# OpenInbox IMAP Edition

Self-hosted unified webmail combining **[OpenInbox](https://github.com/sums001/OpenInbox)**'s clean React UI with **ImapFlow**, **Nodemailer**, and local **SQLite (FTS5 + WAL)** — built for **iCloud**, **Yahoo**, **AOL**, **Gmail**, **Fastmail**, and any custom IMAP/SMTP mailbox using App Passwords.

Runs as a **single lightweight Docker container** with zero external database or Redis required, ready to deploy in **Dockhand**.

## Highlights

- **OpenInbox UI intact:** Unified inbox across all accounts + per-account folders, threaded conversations, dark/light mode, command palette (`⌘K` / `Ctrl+K`), keyboard shortcuts, rich Tiptap composer, labels, filters, snooze, undo/scheduled send, safe HTML sanitization, and blocked remote images.
- **Built-in IMAP + SMTP presets:** One-click setup for **iCloud**, **Yahoo**, **AOL**, **Gmail**, **Fastmail**, and **Custom IMAP/SMTP**.
- **Real-time IMAP IDLE + incremental UID sync:** Background `ImapFlow` engine keeps mailboxes fresh without hammering provider rate limits.
- **Two-way sync:** Mark read/unread, star/unstar, archive, move to spam/trash, permanent delete, and sent messages mirror back to your IMAP provider via a durable retry queue.
- **Local SQLite (FTS5) + disk blobs:** Instant full-text search (`from:`, `has:attachment`, `before:`, `is:unread`) and full attachment storage on `/data/blobs` — no 500 MB D1 cap or R2 setup needed.
- **Encrypted at rest:** App passwords are encrypted with AES-256-GCM using `ENCRYPTION_KEY` (either passed via Dockhand's encrypted env vars or auto-generated in `/data/.encryption_key`).

---

## Deploy in Dockhand

### Option 1 — Dockhand Git Stack (recommended)
1. Push this repo to GitHub (or use your fork).
2. In **Dockhand**, go to **Stacks → New Stack → Git**.
3. Enter the repository URL, branch `main`, and compose path `./docker-compose.yml`.
4. *(Optional)* In Dockhand's **Environment Variables** tab, set:
   - `OPENINBOX_PORT=3000` (or any free port)
   - `ENCRYPTION_KEY=<32+ char random secret>` *(if omitted, a key is auto-generated and saved in `/data/.encryption_key`)*
5. Click **Deploy** and open `http://<your-host>:3000` to finish the 2-step setup wizard.

### Option 2 — Local Docker Compose
```bash
docker compose up -d --build
```
Then open `http://localhost:3000`.

---

## Provider App-Password Settings (Pre-filled in UI)

| Provider | IMAP Server | IMAP Port | SMTP Server | SMTP Port |
| :--- | :--- | :--- | :--- | :--- |
| **iCloud Mail** | `imap.mail.me.com` | `993` (TLS) | `smtp.mail.me.com` | `587` (STARTTLS) |
| **Yahoo Mail** | `imap.mail.yahoo.com` | `993` (TLS) | `smtp.mail.yahoo.com` | `465` (TLS) |
| **AOL Mail** | `imap.aol.com` | `993` (TLS) | `smtp.aol.com` | `465` (TLS) |
| **Gmail** | `imap.gmail.com` | `993` (TLS) | `smtp.gmail.com` | `465` (TLS) |
| **Fastmail** | `imap.fastmail.com` | `993` (TLS) | `smtp.fastmail.com` | `465` (TLS) |

All credentials are verified against both IMAP and SMTP before saving, and folders (`INBOX`, `Sent`, `Archive`, `Spam`/`Junk`, `Trash`) are auto-detected via IMAP `SPECIAL-USE`.

---

## Development

```bash
npm install
npm run typecheck
npm run build
DATA_DIR=./data PORT=3000 npm start
```

## License

MIT (based on [sums001/OpenInbox](https://github.com/sums001/OpenInbox)).
