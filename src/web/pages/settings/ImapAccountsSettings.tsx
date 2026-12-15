import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, ExternalLink, Mail, Pencil, Plus, RefreshCw, Server, Trash2, UsersRound } from 'lucide-react';
import { del, errorText, get, patch, post, put } from '../../lib/api';
import { timeAgo } from '../../lib/format';
import { useSession } from '../../lib/session';
import { cn } from '../../lib/utils';
import type { ImapAccount, UserSummary } from '../../lib/types';
import { detectPresetForEmail, IMAP_PRESETS, IMAP_PRESET_LIST, type ImapPresetId } from '../../../shared/imap-presets';
import { Button } from '../../components/ui/button';
import { Checkbox, Field, Input, PasswordInput, Select, Switch, Tick } from '../../components/ui/form';
import { Alert, Avatar, Badge, Card, CardHeader, EmptyState, PageSpinner, StatusPill } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../components/ui/overlay';

interface FormState {
  providerPreset: ImapPresetId;
  email: string;
  displayName: string;
  password: string;
  imapHost: string;
  imapPort: string;
  imapSecure: boolean;
  imapUsername: string;
  smtpHost: string;
  smtpPort: string;
  smtpSecurity: 'tls' | 'starttls';
  smtpUsername: string;
  syncEnabled: boolean;
  syncTwoWay: boolean;
  initialSyncDays: string;
}

function initialForm(presetId: ImapPresetId = 'icloud', editing?: ImapAccount): FormState {
  if (editing) {
    return {
      providerPreset: editing.providerPreset,
      email: editing.email,
      displayName: editing.displayName,
      password: '',
      imapHost: editing.imapHost,
      imapPort: String(editing.imapPort),
      imapSecure: editing.imapSecure,
      imapUsername: editing.imapUsername,
      smtpHost: editing.smtpHost,
      smtpPort: String(editing.smtpPort),
      smtpSecurity: editing.smtpSecurity,
      smtpUsername: editing.smtpUsername,
      syncEnabled: editing.syncEnabled,
      syncTwoWay: editing.syncTwoWay,
      initialSyncDays: String(editing.initialSyncDays),
    };
  }
  const p = IMAP_PRESETS[presetId];
  return {
    providerPreset: p.id,
    email: '',
    displayName: '',
    password: '',
    imapHost: p.imapHost,
    imapPort: String(p.imapPort),
    imapSecure: p.imapSecure,
    imapUsername: '',
    smtpHost: p.smtpHost,
    smtpPort: String(p.smtpPort),
    smtpSecurity: p.smtpSecurity,
    smtpUsername: '',
    syncEnabled: true,
    syncTwoWay: true,
    initialSyncDays: '30',
  };
}

export function ImapAccountForm({
  editing,
  onSaved,
  onCancel,
  submitLabel,
}: {
  editing?: ImapAccount;
  onSaved: (account: ImapAccount) => void;
  onCancel?: () => void;
  submitLabel?: string;
}) {
  const [form, setForm] = useState<FormState>(() => initialForm('icloud', editing));
  const [showAdvanced, setShowAdvanced] = useState(() => editing?.providerPreset === 'custom');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testInfo, setTestInfo] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const preset = IMAP_PRESETS[form.providerPreset];

  const selectPreset = (id: ImapPresetId) => {
    const p = IMAP_PRESETS[id];
    setForm((f) => ({
      ...f,
      providerPreset: id,
      imapHost: p.imapHost,
      imapPort: String(p.imapPort),
      imapSecure: p.imapSecure,
      smtpHost: p.smtpHost,
      smtpPort: String(p.smtpPort),
      smtpSecurity: p.smtpSecurity,
    }));
    if (id === 'custom') setShowAdvanced(true);
    setTestInfo(null);
    setError(null);
  };

  const onEmailChange = (val: string) => {
    setForm((f) => {
      const next = { ...f, email: val };
      if (!editing) {
        const detected = detectPresetForEmail(val);
        if (detected !== 'custom' && detected !== f.providerPreset) {
          const p = IMAP_PRESETS[detected];
          next.providerPreset = detected;
          next.imapHost = p.imapHost;
          next.imapPort = String(p.imapPort);
          next.imapSecure = p.imapSecure;
          next.smtpHost = p.smtpHost;
          next.smtpPort = String(p.smtpPort);
          next.smtpSecurity = p.smtpSecurity;
        }
      }
      return next;
    });
  };

  const buildPayload = () => ({
    providerPreset: form.providerPreset,
    email: form.email.trim(),
    displayName: form.displayName.trim() || undefined,
    password: form.password,
    imapHost: form.imapHost.trim(),
    imapPort: Number(form.imapPort) || 993,
    imapSecure: form.imapSecure,
    imapUsername: form.imapUsername.trim() || form.email.trim(),
    smtpHost: form.smtpHost.trim(),
    smtpPort: Number(form.smtpPort) || 465,
    smtpSecurity: form.smtpSecurity,
    smtpUsername: form.smtpUsername.trim() || form.email.trim(),
    syncEnabled: form.syncEnabled,
    syncTwoWay: form.syncTwoWay,
    initialSyncDays: Number(form.initialSyncDays),
  });

  const onTest = async () => {
    setError(null);
    setTestInfo(null);
    if (!form.email.trim() || !form.password) {
      setError('Enter your email address and app password first.');
      return;
    }
    setTesting(true);
    try {
      const res = await post<{ ok: boolean; folderMap: Record<string, string>; folders: string[] }>('/imap/test', buildPayload());
      const detected = Object.entries(res.folderMap)
        .filter(([, v]) => !!v)
        .map(([k, v]) => `${k}: ${v}`)
        .join(' · ');
      setTestInfo({ ok: true, text: `IMAP & SMTP verified (${res.folders.length} folders detected — ${detected}).` });
    } catch (e) {
      setTestInfo({ ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
    }
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      if (editing) {
        const p = buildPayload();
        const updated = await patch<ImapAccount>(`/imap/accounts/${editing.id}`, {
          displayName: form.displayName.trim(),
          imapHost: p.imapHost,
          imapPort: p.imapPort,
          imapSecure: p.imapSecure,
          imapUsername: p.imapUsername,
          smtpHost: p.smtpHost,
          smtpPort: p.smtpPort,
          smtpSecurity: p.smtpSecurity,
          smtpUsername: p.smtpUsername,
          ...(form.password ? { password: form.password } : {}),
          syncEnabled: p.syncEnabled,
          syncTwoWay: p.syncTwoWay,
          initialSyncDays: p.initialSyncDays,
        });
        onSaved(updated);
      } else {
        const created = await post<ImapAccount>('/imap/accounts', buildPayload());
        onSaved(created);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      {!editing && (
        <div>
          <div className="mb-1.5 text-[12.5px] font-medium text-fg">Email provider</div>
          <div className="grid grid-cols-3 gap-2">
            {IMAP_PRESET_LIST.map((p) => {
              const active = form.providerPreset === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => selectPreset(p.id)}
                  className={cn(
                    'flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-[12.5px] font-medium transition-colors',
                    active ? 'border-primary bg-primary-soft text-primary-text' : 'border-border bg-surface text-muted hover:bg-surface-2 hover:text-fg',
                  )}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: p.accent }} />
                  <span className="truncate">{p.badge}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <Alert tone="neutral">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{preset.appPasswordNote}</span>
          {preset.appPasswordUrl && (
            <a
              href={preset.appPasswordUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary-text hover:underline"
            >
              Create app password <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      </Alert>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Email address">
          <Input
            type="email"
            required
            disabled={!!editing}
            value={form.email}
            onChange={(e) => onEmailChange(e.target.value)}
            placeholder={form.providerPreset === 'icloud' ? 'you@icloud.com' : form.providerPreset === 'yahoo' ? 'you@yahoo.com' : form.providerPreset === 'aol' ? 'you@aol.com' : 'you@example.com'}
          />
        </Field>
        <Field label="Display name" hint="Shown in the From header when sending.">
          <Input value={form.displayName} onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))} placeholder="Your Name" />
        </Field>
      </div>

      <Field
        label={editing ? 'App password (leave blank to keep current)' : 'App password'}
        hint="Stored encrypted with AES-256-GCM in your local SQLite database."
      >
        <PasswordInput
          required={!editing}
          value={form.password}
          onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
          placeholder={editing ? '••••••••••••••••' : 'xxxx-xxxx-xxxx-xxxx'}
          autoComplete="new-password"
        />
      </Field>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Initial sync window">
          <Select value={form.initialSyncDays} onChange={(e) => setForm((f) => ({ ...f, initialSyncDays: e.target.value }))}>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days (recommended)</option>
            <option value="90">Last 90 days</option>
            <option value="365">Last 1 year</option>
            <option value="0">All recent (up to 250 / folder)</option>
          </Select>
        </Field>
        <div className="flex flex-col justify-end gap-2 pb-1">
          <Checkbox
            checked={form.syncTwoWay}
            onChange={(v) => setForm((f) => ({ ...f, syncTwoWay: v }))}
            label="Two-way sync (mirror read, star, archive & trash)"
          />
          {editing && (
            <Checkbox
              checked={form.syncEnabled}
              onChange={(v) => setForm((f) => ({ ...f, syncEnabled: v }))}
              label="Background IMAP sync enabled"
            />
          )}
        </div>
      </div>

      <div className="rounded-lg border border-border">
        <button
          type="button"
          onClick={() => setShowAdvanced((s) => !s)}
          className="flex w-full items-center justify-between px-3 py-2 text-[12.5px] font-medium text-muted hover:text-fg"
        >
          <span className="flex items-center gap-2">
            <Server className="h-3.5 w-3.5" />
            Server settings ({form.imapHost || 'custom'}:{form.imapPort} · {form.smtpHost || 'custom'}:{form.smtpPort})
          </span>
          <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', showAdvanced && 'rotate-180')} />
        </button>
        {showAdvanced && (
          <div className="space-y-3 border-t border-border p-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="IMAP host" className="sm:col-span-2">
                <Input required value={form.imapHost} onChange={(e) => setForm((f) => ({ ...f, imapHost: e.target.value }))} placeholder="imap.mail.me.com" />
              </Field>
              <Field label="IMAP port">
                <Input required type="number" value={form.imapPort} onChange={(e) => setForm((f) => ({ ...f, imapPort: e.target.value }))} />
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="IMAP username (optional)">
                <Input value={form.imapUsername} onChange={(e) => setForm((f) => ({ ...f, imapUsername: e.target.value }))} placeholder="Defaults to email address" />
              </Field>
              <div className="flex items-end pb-2">
                <Checkbox checked={form.imapSecure} onChange={(v) => setForm((f) => ({ ...f, imapSecure: v }))} label="Implicit TLS (port 993)" />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="SMTP host" className="sm:col-span-2">
                <Input required value={form.smtpHost} onChange={(e) => setForm((f) => ({ ...f, smtpHost: e.target.value }))} placeholder="smtp.mail.me.com" />
              </Field>
              <Field label="SMTP port">
                <Input required type="number" value={form.smtpPort} onChange={(e) => setForm((f) => ({ ...f, smtpPort: e.target.value }))} />
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="SMTP username (optional)">
                <Input value={form.smtpUsername} onChange={(e) => setForm((f) => ({ ...f, smtpUsername: e.target.value }))} placeholder="Defaults to email address" />
              </Field>
              <Field label="SMTP security">
                <Select value={form.smtpSecurity} onChange={(e) => setForm((f) => ({ ...f, smtpSecurity: e.target.value as 'tls' | 'starttls' }))}>
                  <option value="tls">SSL / TLS (port 465)</option>
                  <option value="starttls">STARTTLS (port 587)</option>
                </Select>
              </Field>
            </div>
          </div>
        )}
      </div>

      {testInfo && (
        <Alert tone={testInfo.ok ? 'success' : 'danger'}>
          {testInfo.text}
        </Alert>
      )}
      {error && <Alert tone="danger">{error}</Alert>}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {!editing && (
          <Button type="button" variant="secondary" onClick={onTest} loading={testing} disabled={saving}>
            Test connection
          </Button>
        )}
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={saving || testing}>
            Cancel
          </Button>
        )}
        <Button type="submit" loading={saving} disabled={testing}>
          <Check className="h-4 w-4" />
          {submitLabel ?? (editing ? 'Save changes' : 'Connect mailbox')}
        </Button>
      </div>
    </form>
  );
}

function MailboxAccessDialog({
  account,
  onClose,
  onSaved,
}: {
  account: ImapAccount;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const users = useQuery({ queryKey: ['admin', 'users'], queryFn: () => get<UserSummary[]>('/admin/users') });
  const [members, setMembers] = useState<Record<number, boolean>>(() =>
    Object.fromEntries((account.members ?? []).map((m) => [m.userId, m.canSend])),
  );
  const [saving, setSaving] = useState(false);

  const toggle = (userId: number, on: boolean) =>
    setMembers((prev) => {
      const next = { ...prev };
      if (on) next[userId] = true;
      else delete next[userId];
      return next;
    });

  const setCanSend = (userId: number, canSend: boolean) =>
    setMembers((prev) => (userId in prev ? { ...prev, [userId]: canSend } : prev));

  const save = async () => {
    setSaving(true);
    try {
      const list = Object.entries(members).map(([userId, canSend]) => ({ userId: Number(userId), canSend }));
      await put(`/admin/mailboxes/${account.mailboxId}/members`, { members: list });
      toast.success(`Updated access for ${account.email}`);
      onSaved();
      onClose();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Assign users · ${account.email}`}
      description="Choose who can read this mailbox. Turn off “Can send” for read-only access."
      footerStart={
        <Link to="/admin/users?add=1" className="font-medium text-primary-text hover:underline" onClick={onClose}>
          + Add a new user
        </Link>
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} loading={saving}>
            Save access
          </Button>
        </>
      }
    >
      {users.isLoading ? (
        <div className="py-6 text-center text-[13px] text-muted">Loading users…</div>
      ) : !users.data?.length ? (
        <div className="py-4 text-[13px] text-muted">No users found.</div>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-lg border border-border">
          {users.data.map((u) => {
            const on = u.id in members;
            const canSend = members[u.id] ?? true;
            return (
              <div
                key={u.id}
                className="flex cursor-pointer items-center gap-3 px-3.5 py-2.5 text-[13px] hover:bg-surface-2"
                onClick={() => toggle(u.id, !on)}
              >
                <Tick checked={on} onChange={(v) => toggle(u.id, v)} label={u.name || u.email} />
                <Avatar name={u.name} address={u.email} size={28} />
                <div className="min-w-0 flex-1 leading-tight">
                  <div className="truncate font-medium text-fg">{u.name || u.email}</div>
                  <div className="truncate text-xs text-muted">{u.email}</div>
                </div>
                {on && (
                  <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted" onClick={(e) => e.stopPropagation()}>
                    Can send
                    <Switch checked={canSend} onChange={(v) => setCanSend(u.id, v)} label={`Can send for ${u.email}`} />
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}

export function ImapAccountsSettings() {
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === 'owner' || session?.user?.role === 'admin';
  const qc = useQueryClient();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ImapAccount | null>(null);
  const [managingAccess, setManagingAccess] = useState<ImapAccount | null>(null);
  const [removing, setRemoving] = useState<ImapAccount | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);

  const { data: accounts, isLoading } = useQuery({
    queryKey: ['imap-accounts'],
    queryFn: () => get<ImapAccount[]>('/imap/accounts'),
    refetchInterval: (q) => (q.state.data?.some((a) => a.status === 'syncing' || a.status === 'pending') ? 3000 : 15000),
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['imap-accounts'] });
    void qc.invalidateQueries({ queryKey: ['mailboxes'] });
    void qc.invalidateQueries({ queryKey: ['admin', 'mailboxes'] });
    void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
  };

  const syncOne = async (a: ImapAccount) => {
    setBusyId(a.id);
    try {
      await post(`/imap/accounts/${a.id}/sync`, {});
      toast.success(`Syncing ${a.email}`);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusyId(null);
    }
  };

  const syncAll = async () => {
    setSyncingAll(true);
    try {
      await post('/imap/sync', {});
      toast.success('Sync started for all connected mailboxes');
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setSyncingAll(false);
    }
  };

  const confirmRemove = async () => {
    if (!removing) return;
    setBusyId(removing.id);
    try {
      await del(`/imap/accounts/${removing.id}`);
      toast.success(`Removed ${removing.email}`);
      setRemoving(null);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusyId(null);
    }
  };

  if (isLoading) return <PageSpinner />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-fg">Connected mailboxes</h1>
          <p className="mt-1 text-sm text-muted">
            {isAdmin
              ? 'Connect iCloud, Yahoo, AOL, Gmail, or any IMAP/SMTP mailbox with an app password, and assign which users can access each mailbox.'
              : 'Mailboxes assigned to your account.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {accounts && accounts.length > 0 && (
            <Button variant="secondary" onClick={syncAll} loading={syncingAll}>
              <RefreshCw className="h-3.5 w-3.5" /> Sync all
            </Button>
          )}
          {isAdmin && (
            <Button onClick={() => setAdding(true)}>
              <Plus className="h-4 w-4" /> Add mailbox
            </Button>
          )}
        </div>
      </div>

      {!accounts || accounts.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Mail />}
            tone="primary"
            title={isAdmin ? 'No mailboxes connected yet' : 'No mailboxes assigned yet'}
            action={
              isAdmin ? (
                <Button onClick={() => setAdding(true)}>
                  <Plus className="h-4 w-4" /> Connect iCloud, Yahoo, or AOL
                </Button>
              ) : undefined
            }
          >
            {isAdmin
              ? 'Add your first IMAP account with an app password to start syncing mail into OpenInbox.'
              : 'Ask an admin to assign a mailbox to your account.'}
          </EmptyState>
        </Card>
      ) : (
        <Card>
          <CardHeader
            title={`${accounts.length} connected ${accounts.length === 1 ? 'mailbox' : 'mailboxes'}`}
            description="Background IMAP IDLE keeps your inbox updated automatically."
          />
          <div className="divide-y divide-border">
            {accounts.map((a) => {
              const preset = IMAP_PRESETS[a.providerPreset] ?? IMAP_PRESETS.custom;
              const statusTone = a.status === 'connected' ? 'success' : a.status === 'error' ? 'danger' : a.status === 'syncing' ? 'primary' : 'neutral';
              const statusLabel = a.status === 'connected' ? 'Connected' : a.status === 'syncing' ? 'Syncing…' : a.status === 'error' ? 'Error' : 'Pending';
              const assigned = a.members ?? [];
              return (
                <div key={a.id} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: preset.accent }} />
                      <span className="truncate text-sm font-semibold text-fg">{a.email}</span>
                      <Badge>{preset.badge}</Badge>
                      <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
                      <span>{a.imapHost}:{a.imapPort}</span>
                      <span>·</span>
                      <span>{a.messageCount.toLocaleString()} synced {a.messageCount === 1 ? 'message' : 'messages'}</span>
                      <span>·</span>
                      <span>{a.syncTwoWay ? 'Two-way sync on' : 'Read-only sync'}</span>
                      {a.lastSyncAt && (
                        <>
                          <span>·</span>
                          <span>Synced {timeAgo(a.lastSyncAt)}</span>
                        </>
                      )}
                    </div>
                    {isAdmin && (
                      <div className="text-xs text-muted">
                        Assigned to:{' '}
                        {assigned.length ? (
                          <span className="text-fg">
                            {assigned.map((m) => `${m.name || m.email}${m.canSend ? '' : ' (read-only)'}`).join(', ')}
                          </span>
                        ) : (
                          <span className="text-warning">No users assigned</span>
                        )}
                      </div>
                    )}
                    {a.lastError && <div className="text-xs text-danger">{a.lastError}</div>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button variant="secondary" size="sm" onClick={() => syncOne(a)} loading={busyId === a.id || a.status === 'syncing'}>
                      <RefreshCw className="h-3.5 w-3.5" /> Sync
                    </Button>
                    {isAdmin && (
                      <>
                        <Button variant="secondary" size="sm" onClick={() => setManagingAccess(a)}>
                          <UsersRound className="h-3.5 w-3.5" /> Users ({assigned.length})
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setEditing(a)} aria-label={`Edit ${a.email}`}>
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setRemoving(a)} aria-label={`Remove ${a.email}`}>
                          <Trash2 className="h-3.5 w-3.5 text-danger" />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {managingAccess && (
        <MailboxAccessDialog
          account={managingAccess}
          onClose={() => setManagingAccess(null)}
          onSaved={refresh}
        />
      )}

      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Connect an IMAP mailbox"
        description="Sign in with an app-specific password for iCloud, Yahoo, AOL, Gmail, or any IMAP server."
        size="lg"
      >
        <ImapAccountForm
          onCancel={() => setAdding(false)}
          onSaved={(acc) => {
            setAdding(false);
            toast.success(`Connected ${acc.email} — syncing mail now`);
            refresh();
          }}
        />
      </Dialog>

      <Dialog
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing ? `Edit ${editing.email}` : 'Edit mailbox'}
        size="lg"
      >
        {editing && (
          <ImapAccountForm
            editing={editing}
            onCancel={() => setEditing(null)}
            onSaved={(acc) => {
              setEditing(null);
              toast.success(`Updated ${acc.email}`);
              refresh();
            }}
          />
        )}
      </Dialog>

      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={confirmRemove}
        title="Remove mailbox from OpenInbox?"
        confirmLabel="Remove mailbox"
        danger
        loading={busyId === removing?.id}
        icon={<Trash2 />}
      >
        This removes <strong>{removing?.email}</strong> and its locally cached messages from OpenInbox. Your emails on {removing ? IMAP_PRESETS[removing.providerPreset]?.name ?? 'the mail server' : 'the mail server'} are not deleted.
      </ConfirmDialog>
    </div>
  );
}
