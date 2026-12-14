// Generic SMTP adapter backed by Nodemailer for Node.js / Docker deployments.
// Sends OpenInbox's pre-built raw MIME directly so threading headers and attachments stay exact.
import nodemailer from 'nodemailer';
import { ProviderError, type DomainSetup, type OutgoingMessage, type ProviderAdapter, type SendResult } from './types';

export interface SmtpConfig {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  password: string;
}

export function dotStuff(raw: string): string {
  return raw.replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
}

function createTransport(cfg: SmtpConfig) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.security === 'tls',
    requireTLS: cfg.security === 'starttls',
    auth: cfg.username ? { user: cfg.username, pass: cfg.password } : undefined,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

function toProviderError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const err = e as { responseCode?: number; code?: string; message?: string };
  const code = typeof err?.responseCode === 'number' ? err.responseCode : undefined;
  const retryable = code ? code >= 400 && code < 500 : err?.code === 'ETIMEDOUT' || err?.code === 'ECONNRESET' || err?.code === 'ECONNECTION';
  return new ProviderError(err?.message || String(e), retryable, code);
}

export class SmtpAdapter implements ProviderAdapter {
  readonly type = 'smtp' as const;

  constructor(private config: SmtpConfig) {}

  async validate() {
    const transport = createTransport(this.config);
    try {
      await transport.verify();
      return { account: `${this.config.username || 'anonymous'}@${this.config.host}:${this.config.port}` };
    } catch (e) {
      throw toProviderError(e);
    } finally {
      transport.close();
    }
  }

  async addDomain(): Promise<DomainSetup> {
    return { externalId: null, status: 'verified', records: [], message: 'Connected via SMTP.' };
  }

  async checkDomain(): Promise<DomainSetup> {
    return this.addDomain();
  }

  async send(m: OutgoingMessage): Promise<SendResult> {
    const recipients = [...m.to, ...m.cc, ...m.bcc].map((a) => a.address);
    const unsafe = [m.from.address, ...recipients].find((a) => !/^[^\s\p{Cc}<>]+@[^\s\p{Cc}<>]+$/u.test(a));
    if (unsafe !== undefined) throw new ProviderError('An address contains characters SMTP cannot carry.', false);

    const transport = createTransport(this.config);
    try {
      const info = await transport.sendMail({
        envelope: {
          from: m.from.address,
          to: recipients,
        },
        raw: m.raw,
      });
      const id = info.messageId ? info.messageId.replace(/^<|>$/g, '') : null;
      return { providerMessageId: id };
    } catch (e) {
      throw toProviderError(e);
    } finally {
      transport.close();
    }
  }
}
