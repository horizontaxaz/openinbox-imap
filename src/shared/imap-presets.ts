// Preset IMAP/SMTP server configurations for common consumer and custom email providers.

export type ImapPresetId = 'icloud' | 'yahoo' | 'aol' | 'gmail' | 'fastmail' | 'custom';

export interface ImapPreset {
  id: ImapPresetId;
  name: string;
  badge: string;
  accent: string;
  domains: string[];
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: 'tls' | 'starttls';
  appPasswordUrl?: string;
  appPasswordNote: string;
}

export const IMAP_PRESETS: Record<ImapPresetId, ImapPreset> = {
  icloud: {
    id: 'icloud',
    name: 'iCloud Mail',
    badge: 'iCloud',
    accent: '#0ea5e9',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    smtpSecurity: 'starttls',
    appPasswordUrl: 'https://account.apple.com/account/manage/section/security',
    appPasswordNote: 'Requires an Apple App-Specific Password (Account Security → App-Specific Passwords). Use your full @icloud.com / @me.com email as username.',
  },
  yahoo: {
    id: 'yahoo',
    name: 'Yahoo Mail',
    badge: 'Yahoo',
    accent: '#7c3aed',
    domains: ['yahoo.com', 'ymail.com', 'rocketmail.com'],
    imapHost: 'imap.mail.yahoo.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.mail.yahoo.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    appPasswordUrl: 'https://login.yahoo.com/account/security',
    appPasswordNote: 'Requires a Yahoo App Password (Account Security → External connections → Create app password).',
  },
  aol: {
    id: 'aol',
    name: 'AOL Mail',
    badge: 'AOL',
    accent: '#2563eb',
    domains: ['aol.com', 'aim.com'],
    imapHost: 'imap.aol.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.aol.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    appPasswordUrl: 'https://login.aol.com/account/security',
    appPasswordNote: 'Requires an AOL App Password (Account Security → Generate app password).',
  },
  gmail: {
    id: 'gmail',
    name: 'Gmail',
    badge: 'Gmail',
    accent: '#ea4335',
    domains: ['gmail.com', 'googlemail.com'],
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    appPasswordUrl: 'https://myaccount.google.com/apppasswords',
    appPasswordNote: 'Requires a Google App Password (2-Step Verification must be enabled).',
  },
  fastmail: {
    id: 'fastmail',
    name: 'Fastmail',
    badge: 'Fastmail',
    accent: '#4f46e5',
    domains: ['fastmail.com', 'fastmail.fm'],
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    appPasswordUrl: 'https://app.fastmail.com/settings/security/integrations',
    appPasswordNote: 'Generate a Mail (IMAP/SMTP) app password in Fastmail Privacy & Security settings.',
  },
  custom: {
    id: 'custom',
    name: 'Custom IMAP / SMTP',
    badge: 'IMAP',
    accent: '#64748b',
    domains: [],
    imapHost: '',
    imapPort: 993,
    imapSecure: true,
    smtpHost: '',
    smtpPort: 465,
    smtpSecurity: 'tls',
    appPasswordNote: 'Enter your mail provider’s IMAP and SMTP server details and password or app password.',
  },
};

export const IMAP_PRESET_LIST: ImapPreset[] = [
  IMAP_PRESETS.icloud,
  IMAP_PRESETS.yahoo,
  IMAP_PRESETS.aol,
  IMAP_PRESETS.gmail,
  IMAP_PRESETS.fastmail,
  IMAP_PRESETS.custom,
];

export function detectPresetForEmail(email: string): ImapPresetId {
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  for (const preset of IMAP_PRESET_LIST) {
    if (preset.domains.includes(domain)) return preset.id;
  }
  return 'custom';
}
