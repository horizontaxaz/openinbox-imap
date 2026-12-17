import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, ExternalLink, Pencil, Plus, RefreshCw, Sparkles, Star, Trash2, Wand2 } from 'lucide-react';
import { del, errorText, get, patch, post } from '../../lib/api';
import { useSession } from '../../lib/session';
import { cn } from '../../lib/utils';
import type { AiPrompt, AiProvider } from '../../lib/types';
import {
  AI_PROMPT_PLACEHOLDERS,
  AI_PROVIDER_PRESETS,
  AI_PROVIDER_PRESET_LIST,
  type AiPromptScope,
  type AiProviderType,
} from '../../../shared/ai-presets';
import { Button } from '../../components/ui/button';
import { Checkbox, Field, Input, PasswordInput, Select, Textarea } from '../../components/ui/form';
import { Alert, Badge, Card, CardHeader, EmptyState, PageSpinner, StatusPill } from '../../components/ui/misc';
import { ConfirmDialog, Dialog, useToast } from '../../components/ui/overlay';

interface ProbedModel {
  id: string;
  label?: string;
}

interface ProviderFormState {
  type: AiProviderType;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  isDefault: boolean;
  temperature: string;
  maxTokens: string;
}

function initProviderForm(editing?: AiProvider): ProviderFormState {
  if (editing) {
    return {
      type: editing.type,
      name: editing.name,
      baseUrl: editing.baseUrl,
      model: editing.model,
      apiKey: '',
      isDefault: editing.isDefault,
      temperature: String(editing.temperature),
      maxTokens: String(editing.maxTokens),
    };
  }
  const p = AI_PROVIDER_PRESETS.gemini;
  return {
    type: p.id,
    name: p.name,
    baseUrl: p.defaultBaseUrl,
    model: '',
    apiKey: '',
    isDefault: true,
    temperature: '0.4',
    maxTokens: '1024',
  };
}

function ProviderDialog({
  editing,
  onClose,
  onSaved,
}: {
  editing?: AiProvider;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState<ProviderFormState>(() => initProviderForm(editing));
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [probedModels, setProbedModels] = useState<ProbedModel[]>([]);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [manualModel, setManualModel] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const probeSeq = useRef(0);

  const preset = AI_PROVIDER_PRESETS[form.type];

  const selectType = (id: AiProviderType) => {
    const p = AI_PROVIDER_PRESETS[id];
    setForm((f) => ({
      ...f,
      type: id,
      name: editing ? f.name : p.name,
      baseUrl: p.defaultBaseUrl,
      model: '',
    }));
    setProbedModels([]);
    setProbeError(null);
    setManualModel(false);
    setTestResult(null);
    setError(null);
  };

  const probeModels = useCallback(
    async (opts: { silent?: boolean; type: AiProviderType; baseUrl: string; apiKey: string }) => {
      const seq = ++probeSeq.current;
      setProbeError(null);
      if (!opts.silent) setError(null);
      setFetchingModels(true);
      try {
        const r = await post<{ models: string[]; items?: ProbedModel[] }>('/ai/providers/models', {
          providerId: editing && editing.type === opts.type ? editing.id : undefined,
          type: opts.type,
          baseUrl: opts.baseUrl.trim() || undefined,
          apiKey: opts.apiKey.trim() || undefined,
        });
        if (seq !== probeSeq.current) return;
        const items: ProbedModel[] = r.items?.length ? r.items : r.models.map((id) => ({ id }));
        setProbedModels(items);
        if (items.length > 0) {
          setManualModel(false);
          setForm((f) => (f.model.trim() ? f : { ...f, model: items[0].id }));
        }
        if (!opts.silent) {
          if (items.length) toast.success(`Probed ${items.length} live models from API`);
          else toast.info('Endpoint responded, but returned no models. You can type a model ID manually.');
        }
      } catch (e) {
        if (seq !== probeSeq.current) return;
        const msg = errorText(e);
        setProbeError(msg);
        if (!opts.silent) setError(msg);
      } finally {
        if (seq === probeSeq.current) setFetchingModels(false);
      }
    },
    [editing, toast],
  );

  // Automatically probe available models from the provider API when credentials/URL are ready.
  useEffect(() => {
    const hasStoredKey = !!(editing?.hasApiKey && editing.type === form.type);
    const hasEnteredKey = form.apiKey.trim().length >= 8;
    const hasBaseUrl = !preset.baseUrlEditable || /^https?:\/\/.+/.test(form.baseUrl.trim());
    const ready = hasBaseUrl && (preset.apiKeyRequired ? hasEnteredKey || hasStoredKey : true);
    if (!ready) return;

    const delay = hasStoredKey && !form.apiKey.trim() ? 0 : 600;
    const timer = window.setTimeout(() => {
      void probeModels({ silent: true, type: form.type, baseUrl: form.baseUrl, apiKey: form.apiKey });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [editing, form.type, form.baseUrl, form.apiKey, preset.apiKeyRequired, preset.baseUrlEditable, probeModels]);

  const onTest = async () => {
    setError(null);
    setTestResult(null);
    if (!form.model.trim()) {
      setError('Probe or enter a model ID first.');
      return;
    }
    setTesting(true);
    try {
      const r = await post<{ ok: boolean; preview?: string; error?: string }>('/ai/providers/test', {
        providerId: editing?.id,
        type: form.type,
        baseUrl: form.baseUrl.trim() || undefined,
        model: form.model.trim(),
        apiKey: form.apiKey.trim() || undefined,
      });
      if (r.ok) {
        setTestResult({ ok: true, text: `Connected! Model replied: "${r.preview ?? 'OK'}"` });
      } else {
        setTestResult({ ok: false, text: r.error || 'Connection test failed.' });
      }
    } catch (e) {
      setTestResult({ ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
    }
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim() || preset.name,
        type: form.type,
        baseUrl: form.baseUrl.trim() || undefined,
        model: form.model.trim(),
        isDefault: form.isDefault,
        temperature: Number(form.temperature) || 0.4,
        maxTokens: Number(form.maxTokens) || 1024,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      };
      if (editing) {
        await patch(`/ai/providers/${editing.id}`, payload);
        toast.success(`Updated ${payload.name}`);
      } else {
        await post('/ai/providers', payload);
        toast.success(`Added ${payload.name}`);
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const showSelect = probedModels.length > 0 && !manualModel;
  const modelInProbed = probedModels.some((m) => m.id === form.model);

  return (
    <Dialog
      open
      onClose={onClose}
      title={editing ? `Edit ${editing.name}` : 'Add AI provider'}
      description="Connect Google Gemini, Anthropic Claude, OpenAI, Z.AI (GLM), or any OpenAI-compatible server."
      size="lg"
    >
      <form onSubmit={onSubmit} className="space-y-4">
        <div>
          <div className="mb-1.5 text-[12.5px] font-medium text-fg">Provider</div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {AI_PROVIDER_PRESET_LIST.map((p) => {
              const active = form.type === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => selectType(p.id)}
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

        <Alert tone="neutral">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{preset.note}</span>
            {preset.docsUrl && (
              <a href={preset.docsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-primary-text hover:underline">
                Get API key <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        </Alert>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Display name">
            <Input required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder={preset.name} />
          </Field>
          <Field
            label={editing?.hasApiKey ? 'API key (leave blank to keep current)' : preset.apiKeyRequired ? 'API key' : 'API key (optional)'}
            hint="Encrypted with AES-256-GCM in SQLite."
          >
            <PasswordInput
              required={preset.apiKeyRequired && !editing?.hasApiKey}
              value={form.apiKey}
              onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value }))}
              placeholder={editing?.hasApiKey ? '••••••••••••••••' : preset.apiKeyRequired ? 'sk-...' : 'Optional for local servers'}
              autoComplete="new-password"
            />
          </Field>
        </div>

        {preset.baseUrlEditable && (
          <Field
            label="Base URL"
            hint={
              form.type === 'zai'
                ? 'Default: https://api.z.ai/api/paas/v4 (or https://api.z.ai/api/coding/paas/v4 for GLM Coding Plan)'
                : 'Base URL ending in /v1 (e.g. https://openrouter.ai/api/v1 or http://host.docker.internal:11434/v1)'
            }
          >
            <Input
              required
              value={form.baseUrl}
              onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
              placeholder={form.type === 'zai' ? 'https://api.z.ai/api/paas/v4' : 'https://openrouter.ai/api/v1'}
            />
          </Field>
        )}

        <Field
          label="Model"
          hint={
            fetchingModels
              ? `Probing ${preset.name} API for live available models…`
              : probedModels.length > 0
                ? `Loaded ${probedModels.length} live models directly from the ${preset.name} API.`
                : probeError
                  ? `Could not auto-probe models (${probeError}). You can type a model ID manually or retry probing.`
                  : 'Models are probed live from the API once you enter your API key / Base URL, or you can type a model ID manually.'
          }
        >
          <div className="flex gap-2">
            {showSelect ? (
              <Select
                required
                value={form.model}
                onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
                className="flex-1"
              >
                {!form.model && <option value="">Select a probed model…</option>}
                {form.model && !modelInProbed && (
                  <option value={form.model}>{form.model} (current)</option>
                )}
                {probedModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label ? `${m.label} (${m.id})` : m.id}
                  </option>
                ))}
              </Select>
            ) : (
              <Input
                required
                value={form.model}
                onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
                placeholder={preset.modelPlaceholder}
                className="flex-1"
              />
            )}
            <Button
              type="button"
              variant="secondary"
              onClick={() => void probeModels({ silent: false, type: form.type, baseUrl: form.baseUrl, apiKey: form.apiKey })}
              loading={fetchingModels}
              title="Query the provider API for its live list of models"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Probe models
            </Button>
          </div>
          {probedModels.length > 0 && (
            <div className="mt-1.5 flex items-center justify-between text-[11.5px] text-muted">
              <span>{showSelect ? 'Using live API model list' : 'Manual model ID override'}</span>
              <button
                type="button"
                onClick={() => setManualModel((m) => !m)}
                className="font-medium text-primary-text hover:underline"
              >
                {showSelect ? 'Type custom model ID instead' : `Pick from ${probedModels.length} probed models`}
              </button>
            </div>
          )}
        </Field>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Temperature (0–2)">
            <Input type="number" step="0.1" min="0" max="2" value={form.temperature} onChange={(e) => setForm((f) => ({ ...f, temperature: e.target.value }))} />
          </Field>
          <Field label="Max output tokens">
            <Input type="number" step="64" min="64" max="16384" value={form.maxTokens} onChange={(e) => setForm((f) => ({ ...f, maxTokens: e.target.value }))} />
          </Field>
          <div className="flex items-end pb-2">
            <Checkbox checked={form.isDefault} onChange={(v) => setForm((f) => ({ ...f, isDefault: v }))} label="Set as default provider" />
          </div>
        </div>

        {testResult && <Alert tone={testResult.ok ? 'success' : 'danger'}>{testResult.text}</Alert>}
        {error && <Alert tone="danger">{error}</Alert>}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onTest} loading={testing} disabled={saving}>
            Test connection
          </Button>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving || testing}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={testing}>
            <Check className="h-4 w-4" />
            {editing ? 'Save provider' : 'Add provider'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

interface PromptFormState {
  name: string;
  description: string;
  systemPrompt: string;
  promptTemplate: string;
  scope: AiPromptScope;
  askInput: boolean;
  inputLabel: string;
  providerId: string;
  shared: boolean;
}

function initPromptForm(editing?: AiPrompt): PromptFormState {
  if (editing) {
    return {
      name: editing.name,
      description: editing.description,
      systemPrompt: editing.systemPrompt,
      promptTemplate: editing.promptTemplate,
      scope: editing.scope,
      askInput: editing.askInput,
      inputLabel: editing.inputLabel,
      providerId: editing.providerId ? String(editing.providerId) : '',
      shared: editing.shared,
    };
  }
  return {
    name: '',
    description: '',
    systemPrompt: 'You are an expert email assistant. Write natural, concise replies ready to send. Output ONLY the email body.',
    promptTemplate:
      'Write a reply to {{sender}} about "{{subject}}".\n\nInstructions:\n{{instructions}}\n\nOriginal email:\n{{email_body}}\n\nSign off as {{my_name}}.',
    scope: 'reply',
    askInput: true,
    inputLabel: 'Key points to include',
    providerId: '',
    shared: false,
  };
}

function PromptDialog({
  editing,
  providers,
  isAdmin,
  onClose,
  onSaved,
}: {
  editing?: AiPrompt;
  providers: AiProvider[];
  isAdmin: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState<PromptFormState>(() => initPromptForm(editing));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const templateRef = useRef<HTMLTextAreaElement>(null);

  const insertPlaceholder = (token: string) => {
    const el = templateRef.current;
    if (!el) {
      setForm((f) => ({ ...f, promptTemplate: `${f.promptTemplate}${token}` }));
      return;
    }
    const start = el.selectionStart ?? form.promptTemplate.length;
    const end = el.selectionEnd ?? start;
    const next = form.promptTemplate.slice(0, start) + token + form.promptTemplate.slice(end);
    setForm((f) => ({ ...f, promptTemplate: next }));
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    }, 0);
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        description: form.description.trim(),
        systemPrompt: form.systemPrompt.trim(),
        promptTemplate: form.promptTemplate.trim(),
        scope: form.scope,
        askInput: form.askInput,
        inputLabel: form.inputLabel.trim(),
        providerId: form.providerId ? Number(form.providerId) : null,
        shared: isAdmin ? form.shared : false,
      };
      if (editing) {
        await patch(`/ai/prompts/${editing.id}`, payload);
        toast.success(`Saved prompt "${payload.name}"`);
      } else {
        await post('/ai/prompts', payload);
        toast.success(`Created prompt "${payload.name}"`);
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={editing ? `Edit prompt · ${editing.name}` : 'New custom prompt'}
      description="Works like ThunderAI custom prompts: save reusable instructions with placeholders to tailor replies in one click."
      size="lg"
    >
      <form onSubmit={onSubmit} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Prompt name">
            <Input required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Support Follow-up" autoFocus />
          </Field>
          <Field label="Show in">
            <Select value={form.scope} onChange={(e) => setForm((f) => ({ ...f, scope: e.target.value as AiPromptScope }))}>
              <option value="reply">Replies only</option>
              <option value="compose">New emails / drafts</option>
              <option value="both">Both replies &amp; new emails</option>
            </Select>
          </Field>
        </div>

        <Field label="Short description (optional)">
          <Input value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} placeholder="Friendly status update asking for order number" />
        </Field>

        <Field
          label="Custom prompt"
          hint="Click a placeholder to insert it (ThunderAI {%author%}, {%mail_text_body%}, {%additional_text%} syntax also works). If omitted, email context is appended automatically."
        >
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {AI_PROMPT_PLACEHOLDERS.map((p) => (
              <button
                key={p.token}
                type="button"
                title={p.description}
                onClick={() => insertPlaceholder(p.token)}
                className="rounded-md border border-border bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-muted transition-colors hover:border-primary hover:text-primary-text"
              >
                {p.token}
              </button>
            ))}
          </div>
          <Textarea
            ref={templateRef}
            required
            rows={6}
            value={form.promptTemplate}
            onChange={(e) => setForm((f) => ({ ...f, promptTemplate: e.target.value }))}
            className="min-h-32 font-mono text-[12.5px]"
          />
        </Field>

        <Field label="System prompt (optional)" hint="Sets the AI's persona, tone rules, or formatting constraints.">
          <Textarea
            rows={2}
            value={form.systemPrompt}
            onChange={(e) => setForm((f) => ({ ...f, systemPrompt: e.target.value }))}
            className="min-h-16"
          />
        </Field>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Checkbox
              checked={form.askInput}
              onChange={(v) => setForm((f) => ({ ...f, askInput: v }))}
              label="Ask for quick instructions before running"
            />
            {form.askInput && (
              <Input
                value={form.inputLabel}
                onChange={(e) => setForm((f) => ({ ...f, inputLabel: e.target.value }))}
                placeholder="Prompt label (e.g. Key points to mention)"
              />
            )}
          </div>
          <Field label="Provider override (optional)" hint="Leave default to use your default AI provider.">
            <Select value={form.providerId} onChange={(e) => setForm((f) => ({ ...f, providerId: e.target.value }))}>
              <option value="">Use default AI provider</option>
              {providers.map((p) => (
                <option key={p.id} value={String(p.id)}>
                  {p.name} ({p.model})
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {isAdmin && (
          <Checkbox
            checked={form.shared}
            onChange={(v) => setForm((f) => ({ ...f, shared: v }))}
            label="Share this prompt with all users on this server"
          />
        )}

        {error && <Alert tone="danger">{error}</Alert>}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" loading={saving}>
            <Check className="h-4 w-4" />
            {editing ? 'Save prompt' : 'Create prompt'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function AiSettings() {
  const { data: session } = useSession();
  const isAdmin = session?.user?.role === 'owner' || session?.user?.role === 'admin';
  const qc = useQueryClient();
  const toast = useToast();

  const providersQuery = useQuery({ queryKey: ['ai', 'providers'], queryFn: () => get<AiProvider[]>('/ai/providers') });
  const promptsQuery = useQuery({ queryKey: ['ai', 'prompts'], queryFn: () => get<AiPrompt[]>('/ai/prompts') });

  const [addingProvider, setAddingProvider] = useState(false);
  const [editingProvider, setEditingProvider] = useState<AiProvider | null>(null);
  const [deletingProvider, setDeletingProvider] = useState<AiProvider | null>(null);
  const [addingPrompt, setAddingPrompt] = useState(false);
  const [editingPrompt, setEditingPrompt] = useState<AiPrompt | null>(null);
  const [deletingPrompt, setDeletingPrompt] = useState<AiPrompt | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['ai', 'providers'] });
    void qc.invalidateQueries({ queryKey: ['ai', 'prompts'] });
  };

  const setDefaultProvider = async (p: AiProvider) => {
    setBusy(`def-${p.id}`);
    try {
      await patch(`/ai/providers/${p.id}`, { isDefault: true });
      toast.success(`${p.name} set as default`);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const duplicatePrompt = async (p: AiPrompt) => {
    setBusy(`dup-${p.id}`);
    try {
      await post('/ai/prompts', {
        name: `${p.name} (copy)`,
        description: p.description,
        systemPrompt: p.systemPrompt,
        promptTemplate: p.promptTemplate,
        scope: p.scope,
        askInput: p.askInput,
        inputLabel: p.inputLabel,
        providerId: p.providerId,
        shared: false,
      });
      toast.success(`Duplicated "${p.name}"`);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  if (providersQuery.isLoading || promptsQuery.isLoading) return <PageSpinner />;

  const providers = providersQuery.data ?? [];
  const prompts = promptsQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-fg">AI Assistant</h1>
        <p className="mt-1 text-sm text-muted">
          Configure AI providers (Gemini, Anthropic, OpenAI, Z.AI GLM, or any OpenAI-compatible server) and save reusable ThunderAI-style custom prompts to tailor replies.
        </p>
      </div>

      {/* Providers section */}
      <Card>
        <CardHeader
          icon={<Sparkles />}
          title="AI Providers"
          description={
            isAdmin
              ? 'API keys are encrypted at rest and never sent to browsers.'
              : 'Configured by your server admin for all users.'
          }
          action={
            isAdmin ? (
              <Button size="sm" onClick={() => setAddingProvider(true)}>
                <Plus className="h-3.5 w-3.5" /> Add provider
              </Button>
            ) : undefined
          }
        />
        {providers.length === 0 ? (
          <EmptyState
            icon={<Sparkles />}
            tone="primary"
            title="No AI provider configured yet"
            action={
              isAdmin ? (
                <Button onClick={() => setAddingProvider(true)}>
                  <Plus className="h-4 w-4" /> Add Gemini, Anthropic, OpenAI, or Z.AI GLM
                </Button>
              ) : undefined
            }
          >
            {isAdmin
              ? 'Connect at least one AI provider to enable AI-assisted replies inside the composer.'
              : 'Ask an admin to configure an AI provider.'}
          </EmptyState>
        ) : (
          <div className="divide-y divide-border">
            {providers.map((p) => {
              const preset = AI_PROVIDER_PRESETS[p.type] ?? AI_PROVIDER_PRESETS.openai_compatible;
              return (
                <div key={p.id} className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: preset.accent }} />
                      <span className="truncate text-sm font-semibold text-fg">{p.name}</span>
                      <Badge>{preset.badge}</Badge>
                      {p.isDefault && <StatusPill tone="success">Default</StatusPill>}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted">
                      <span className="font-mono text-fg">{p.model}</span>
                      <span>·</span>
                      <span className="truncate">{p.baseUrl}</span>
                      <span>·</span>
                      <span>{p.hasApiKey ? 'API key saved' : 'No API key'}</span>
                    </div>
                  </div>
                  {isAdmin && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {!p.isDefault && (
                        <Button variant="secondary" size="sm" loading={busy === `def-${p.id}`} onClick={() => setDefaultProvider(p)}>
                          <Star className="h-3.5 w-3.5" /> Make default
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" onClick={() => setEditingProvider(p)} aria-label={`Edit ${p.name}`}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setDeletingProvider(p)} aria-label={`Delete ${p.name}`}>
                        <Trash2 className="h-3.5 w-3.5 text-danger" />
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Custom Prompts section */}
      <Card>
        <CardHeader
          icon={<Wand2 />}
          title="Custom Prompts"
          description="Saved prompts appear directly in the AI Reply assistant inside the composer."
          action={
            <Button size="sm" onClick={() => setAddingPrompt(true)}>
              <Plus className="h-3.5 w-3.5" /> New prompt
            </Button>
          }
        />
        {prompts.length === 0 ? (
          <EmptyState
            icon={<Wand2 />}
            title="No custom prompts yet"
            action={
              <Button onClick={() => setAddingPrompt(true)}>
                <Plus className="h-4 w-4" /> Create custom prompt
              </Button>
            }
          >
            Save prompts with your preferred tone, language, signature style, or placeholders.
          </EmptyState>
        ) : (
          <div className="divide-y divide-border">
            {prompts.map((p) => {
              const overrideProvider = p.providerId ? providers.find((x) => x.id === p.providerId) : null;
              return (
                <div key={p.id} className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-fg">{p.name}</span>
                      <Badge>{p.scope === 'both' ? 'Reply & Compose' : p.scope === 'reply' ? 'Reply' : 'Compose'}</Badge>
                      {p.askInput && <Badge tone="primary">Asks input</Badge>}
                      {p.shared && <Badge tone="success">Shared</Badge>}
                      {overrideProvider && <Badge>{overrideProvider.model}</Badge>}
                    </div>
                    {p.description && <p className="text-xs text-muted">{p.description}</p>}
                    <p className="line-clamp-2 font-mono text-[11.5px] text-faint">{p.promptTemplate}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="ghost" size="sm" loading={busy === `dup-${p.id}`} onClick={() => duplicatePrompt(p)} aria-label={`Duplicate ${p.name}`}>
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                    {p.canEdit && (
                      <>
                        <Button variant="ghost" size="sm" onClick={() => setEditingPrompt(p)} aria-label={`Edit ${p.name}`}>
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setDeletingPrompt(p)} aria-label={`Delete ${p.name}`}>
                          <Trash2 className="h-3.5 w-3.5 text-danger" />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {(addingProvider || editingProvider) && (
        <ProviderDialog
          editing={editingProvider ?? undefined}
          onClose={() => {
            setAddingProvider(false);
            setEditingProvider(null);
          }}
          onSaved={refresh}
        />
      )}

      {(addingPrompt || editingPrompt) && (
        <PromptDialog
          editing={editingPrompt ?? undefined}
          providers={providers}
          isAdmin={isAdmin}
          onClose={() => {
            setAddingPrompt(false);
            setEditingPrompt(null);
          }}
          onSaved={refresh}
        />
      )}

      <ConfirmDialog
        open={!!deletingProvider}
        onClose={() => setDeletingProvider(null)}
        title={`Delete ${deletingProvider?.name}?`}
        confirmLabel="Delete provider"
        danger
        loading={busy === `del-p-${deletingProvider?.id}`}
        onConfirm={async () => {
          if (!deletingProvider) return;
          setBusy(`del-p-${deletingProvider.id}`);
          try {
            await del(`/ai/providers/${deletingProvider.id}`);
            toast.success(`Removed ${deletingProvider.name}`);
            setDeletingProvider(null);
            refresh();
          } catch (e) {
            toast.error(errorText(e));
          } finally {
            setBusy(null);
          }
        }}
      >
        Prompts pinned to this provider will fall back to your default provider.
      </ConfirmDialog>

      <ConfirmDialog
        open={!!deletingPrompt}
        onClose={() => setDeletingPrompt(null)}
        title={`Delete "${deletingPrompt?.name}"?`}
        confirmLabel="Delete prompt"
        danger
        loading={busy === `del-pr-${deletingPrompt?.id}`}
        onConfirm={async () => {
          if (!deletingPrompt) return;
          setBusy(`del-pr-${deletingPrompt.id}`);
          try {
            await del(`/ai/prompts/${deletingPrompt.id}`);
            toast.success(`Deleted "${deletingPrompt.name}"`);
            setDeletingPrompt(null);
            refresh();
          } catch (e) {
            toast.error(errorText(e));
          } finally {
            setBusy(null);
          }
        }}
      >
        This custom prompt will be permanently removed.
      </ConfirmDialog>
    </div>
  );
}
