import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookmarkPlus, Check, Copy, RefreshCw, Settings, Sparkles, X } from 'lucide-react';
import { errorText, get, post } from '../../lib/api';
import { cn, copyText } from '../../lib/utils';
import type { AiPrompt, AiProvider } from '../../lib/types';
import { Button } from '../../components/ui/button';
import { Input, Select } from '../../components/ui/form';
import { Alert } from '../../components/ui/misc';
import { useToast } from '../../components/ui/overlay';

export function AiReplyPanel({
  isReply,
  replyToMessageId,
  subject,
  fromEmail,
  getDraftText,
  onInsert,
  onReplace,
  onClose,
}: {
  isReply: boolean;
  replyToMessageId?: number | null;
  subject: string;
  fromEmail: string;
  getDraftText: () => string;
  onInsert: (text: string) => void;
  onReplace: (text: string) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const providersQ = useQuery({ queryKey: ['ai', 'providers'], queryFn: () => get<AiProvider[]>('/ai/providers'), staleTime: 60_000 });
  const promptsQ = useQuery({ queryKey: ['ai', 'prompts'], queryFn: () => get<AiPrompt[]>('/ai/prompts'), staleTime: 60_000 });

  const providers = useMemo(() => providersQ.data ?? [], [providersQ.data]);
  const allPrompts = useMemo(() => promptsQ.data ?? [], [promptsQ.data]);
  const scopedPrompts = useMemo(() => {
    const filtered = allPrompts.filter((p) => p.scope === 'both' || (isReply ? p.scope === 'reply' : p.scope === 'compose'));
    return filtered.length ? filtered : allPrompts;
  }, [allPrompts, isReply]);

  const [selectedPromptId, setSelectedPromptId] = useState<number | 'custom' | null>(null);
  const [providerOverride, setProviderOverride] = useState<string>('');
  const [additionalInput, setAdditionalInput] = useState('');
  const [customPrompt, setCustomPrompt] = useState('');
  const [saveName, setSaveName] = useState('');
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [showSavePrompt, setShowSavePrompt] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ text: string; providerName: string; model: string } | null>(null);

  const activePromptId = selectedPromptId ?? scopedPrompts[0]?.id ?? 'custom';
  const activePrompt = activePromptId === 'custom' ? null : allPrompts.find((p) => p.id === activePromptId) ?? null;

  const generate = async (overridePromptId?: number | 'custom') => {
    const chosenId = overridePromptId ?? activePromptId;
    if (chosenId === 'custom' && !customPrompt.trim() && !additionalInput.trim()) {
      setError('Type a prompt or instruction first.');
      return;
    }
    setError(null);
    setGenerating(true);
    try {
      const r = await post<{ text: string; providerName: string; model: string }>('/ai/generate', {
        promptId: chosenId === 'custom' ? null : chosenId,
        customPrompt: chosenId === 'custom' ? (customPrompt.trim() || additionalInput.trim()) : undefined,
        providerId: providerOverride ? Number(providerOverride) : null,
        replyToMessageId: replyToMessageId ?? null,
        subject,
        fromEmail,
        draftText: getDraftText(),
        additionalInput: additionalInput.trim(),
      });
      setResult(r);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setGenerating(false);
    }
  };

  const saveQuickCustomPrompt = async () => {
    const text = customPrompt.trim() || additionalInput.trim();
    if (!saveName.trim() || !text) return;
    setSavingPrompt(true);
    try {
      const created = await post<AiPrompt>('/ai/prompts', {
        name: saveName.trim(),
        promptTemplate: text,
        scope: isReply ? 'reply' : 'both',
        askInput: false,
      });
      await qc.invalidateQueries({ queryKey: ['ai', 'prompts'] });
      setSelectedPromptId(created.id);
      setSaveName('');
      setShowSavePrompt(false);
      toast.success(`Saved prompt "${created.name}"`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setSavingPrompt(false);
    }
  };

  if (providersQ.isLoading || promptsQ.isLoading) {
    return (
      <div className="border-t border-border bg-surface-2/60 px-4 py-3 text-xs text-muted">
        Loading AI assistant…
      </div>
    );
  }

  if (providers.length === 0) {
    return (
      <div className="border-t border-border bg-surface-2/60 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
          <span className="flex items-center gap-2 text-muted">
            <Sparkles className="h-3.5 w-3.5 text-primary-text" />
            No AI provider configured yet (supports Gemini, Anthropic, OpenAI, Z.AI GLM, and OpenAI-compatible).
          </span>
          <div className="flex items-center gap-2">
            <Link
              to="/settings/ai"
              className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-fg hover:bg-primary-hover"
            >
              <Settings className="h-3 w-3" /> Configure AI
            </Link>
            <button type="button" onClick={onClose} className="grid h-7 w-7 place-items-center rounded-md text-faint hover:bg-surface-2 hover:text-fg" aria-label="Close AI panel">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5 border-t border-border bg-surface-2/60 px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-primary-text">
          <Sparkles className="h-3.5 w-3.5" /> AI Assistant
        </span>
        {providers.length > 1 && (
          <Select
            value={providerOverride}
            onChange={(e) => setProviderOverride(e.target.value)}
            className="h-7 w-auto max-w-[200px] py-0 pr-7 pl-2 text-xs"
            aria-label="AI Provider"
          >
            <option value="">Default ({providers.find((p) => p.isDefault)?.name ?? providers[0]?.name})</option>
            {providers.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name} ({p.model})
              </option>
            ))}
          </Select>
        )}
        <div className="flex-1" />
        <Link to="/settings/ai" className="text-[11.5px] font-medium text-muted hover:text-fg">
          Manage prompts
        </Link>
        <button type="button" onClick={onClose} className="grid h-6 w-6 place-items-center rounded-md text-faint hover:bg-surface-2 hover:text-fg" aria-label="Close AI panel">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* ThunderAI-style saved custom prompt pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        {scopedPrompts.map((p) => {
          const active = activePromptId === p.id;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => {
                setSelectedPromptId(p.id);
                setError(null);
              }}
              title={p.description || p.promptTemplate}
              className={cn(
                'rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                active
                  ? 'border-primary bg-primary-soft text-primary-text'
                  : 'border-border bg-surface text-muted hover:border-border-strong hover:text-fg',
              )}
            >
              {p.name}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => {
            setSelectedPromptId('custom');
            setError(null);
          }}
          className={cn(
            'rounded-full border border-dashed px-2.5 py-1 text-xs font-medium transition-colors',
            activePromptId === 'custom'
              ? 'border-primary bg-primary-soft text-primary-text'
              : 'border-border bg-surface text-muted hover:border-border-strong hover:text-fg',
          )}
        >
          + One-off custom
        </button>
      </div>

      {/* Input row */}
      <div className="flex flex-wrap items-center gap-2">
        {activePromptId === 'custom' ? (
          <Input
            value={customPrompt}
            onChange={(e) => setCustomPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void generate('custom');
              }
            }}
            placeholder="Describe how to tailor this reply (e.g. 'Reply warmly in Spanish and suggest Friday at 3pm')"
            className="h-8 flex-1 text-xs"
            autoFocus
          />
        ) : (
          <Input
            value={additionalInput}
            onChange={(e) => setAdditionalInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void generate();
              }
            }}
            placeholder={activePrompt?.inputLabel || 'Optional extra instructions (e.g. "Say Tuesday at 2pm works")'}
            className="h-8 flex-1 text-xs"
          />
        )}
        {activePromptId === 'custom' && (customPrompt.trim() || additionalInput.trim()) && (
          <Button type="button" variant="ghost" size="sm" onClick={() => setShowSavePrompt((s) => !s)} title="Save as reusable custom prompt">
            <BookmarkPlus className="h-3.5 w-3.5" /> Save
          </Button>
        )}
        <Button type="button" variant="primary" size="sm" onClick={() => void generate()} loading={generating}>
          <Sparkles className="h-3.5 w-3.5" /> Generate
        </Button>
      </div>

      {showSavePrompt && activePromptId === 'custom' && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface p-2">
          <Input
            value={saveName}
            onChange={(e) => setSaveName(e.target.value)}
            placeholder="Name for this saved prompt…"
            className="h-7 flex-1 text-xs"
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void saveQuickCustomPrompt();
              }
            }}
          />
          <Button type="button" variant="primary" size="xs" onClick={saveQuickCustomPrompt} loading={savingPrompt} disabled={!saveName.trim()}>
            Save prompt
          </Button>
        </div>
      )}

      {error && <Alert tone="danger">{error}</Alert>}

      {result && (
        <div className="space-y-2 rounded-lg border border-border bg-surface p-3">
          <div className="flex items-center justify-between gap-2 text-[11px] text-faint">
            <span>
              Generated by <strong className="font-medium text-muted">{result.providerName}</strong> ({result.model})
            </span>
          </div>
          <div className="scroll-thin max-h-48 overflow-y-auto text-[13px] whitespace-pre-wrap text-fg">{result.text}</div>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <Button
              type="button"
              variant="primary"
              size="xs"
              onClick={() => {
                onInsert(result.text);
                setResult(null);
                onClose();
              }}
            >
              <Check className="h-3 w-3" /> Insert into reply
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => {
                onReplace(result.text);
                setResult(null);
                onClose();
              }}
            >
              Replace draft
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => void generate()} loading={generating}>
              <RefreshCw className="h-3 w-3" /> Regenerate
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => void copyText(result.text).then(() => toast.success('Copied reply'))}
            >
              <Copy className="h-3 w-3" /> Copy
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
