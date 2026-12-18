// AI Reply Assistant service:
//   - Multi-provider REST clients (Google Gemini, Anthropic Claude, OpenAI, Z.AI GLM, OpenAI-compatible)
//   - AES-256-GCM encrypted API keys in SQLite
//   - ThunderAI-style saved custom prompts with placeholder interpolation and auto-context fallback
import type { Env } from '../env';
import type { SessionUser } from '../types';
import { all, first, run } from '../db/db';
import { decrypt, encrypt } from '../lib/crypto';
import { badRequest, errorMessage, forbidden, HttpError, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { assertMessage } from '../auth/access';
import {
  AI_PROVIDER_PRESETS,
  DEFAULT_AI_PROMPTS,
  type AiPromptScope,
  type AiProviderType,
} from '../../shared/ai-presets';

export interface AiProviderRow {
  id: number;
  name: string;
  type: AiProviderType;
  base_url: string;
  model: string;
  api_key_enc: string | null;
  is_default: number;
  temperature: number;
  max_tokens: number;
  created_by: number | null;
  created_at: number;
  updated_at: number;
}

export interface AiProviderSummary {
  id: number;
  name: string;
  type: AiProviderType;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  isDefault: boolean;
  temperature: number;
  maxTokens: number;
  createdAt: number;
}

export interface AiPromptRow {
  id: number;
  user_id: number | null;
  name: string;
  description: string;
  system_prompt: string;
  prompt_template: string;
  scope: AiPromptScope;
  ask_input: number;
  input_label: string;
  provider_id: number | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

export interface AiPromptSummary {
  id: number;
  shared: boolean;
  canEdit: boolean;
  name: string;
  description: string;
  systemPrompt: string;
  promptTemplate: string;
  scope: AiPromptScope;
  askInput: boolean;
  inputLabel: string;
  providerId: number | null;
  sortOrder: number;
  createdAt: number;
}

export interface AiProviderInput {
  name: string;
  type: AiProviderType;
  baseUrl?: string;
  model: string;
  apiKey?: string;
  isDefault?: boolean;
  temperature?: number;
  maxTokens?: number;
}

export interface AiPromptInput {
  name: string;
  description?: string;
  systemPrompt?: string;
  promptTemplate: string;
  scope?: AiPromptScope;
  askInput?: boolean;
  inputLabel?: string;
  providerId?: number | null;
  shared?: boolean;
  sortOrder?: number;
}

function isAdmin(user: Pick<SessionUser, 'role'>): boolean {
  return user.role === 'owner' || user.role === 'admin';
}

function toProviderSummary(r: AiProviderRow): AiProviderSummary {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    baseUrl: r.base_url,
    model: r.model,
    hasApiKey: !!r.api_key_enc,
    isDefault: !!r.is_default,
    temperature: r.temperature,
    maxTokens: r.max_tokens,
    createdAt: r.created_at,
  };
}

function toPromptSummary(r: AiPromptRow, user: Pick<SessionUser, 'id' | 'role'>): AiPromptSummary {
  const shared = r.user_id === null;
  const canEdit = shared ? isAdmin(user) : r.user_id === user.id;
  return {
    id: r.id,
    shared,
    canEdit,
    name: r.name,
    description: r.description,
    systemPrompt: r.system_prompt,
    promptTemplate: r.prompt_template,
    scope: r.scope,
    askInput: !!r.ask_input,
    inputLabel: r.input_label,
    providerId: r.provider_id,
    sortOrder: r.sort_order,
    createdAt: r.created_at,
  };
}

function resolveBaseUrl(type: AiProviderType, baseUrl?: string): string {
  const trimmed = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (trimmed) return trimmed;
  return AI_PROVIDER_PRESETS[type].defaultBaseUrl;
}

// Strip <think>...</think> reasoning traces emitted by some GLM / DeepSeek / Qwen models.
export function stripReasoningTags(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function extractErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string } | string;
      message?: string;
      detail?: string;
    };
    const msg =
      (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message) ||
      parsed.message ||
      parsed.detail;
    if (msg) return `HTTP ${status}: ${msg}`;
  } catch {
    // plain text body
  }
  return `HTTP ${status}: ${bodyText.slice(0, 300) || 'Request failed'}`;
}

function formatNetworkError(e: unknown): string {
  const base = errorMessage(e);
  const cause = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  if (cause && typeof cause === 'object') {
    const c = cause as { code?: string; message?: string };
    const extra = [c.code, c.message].filter(Boolean).join(': ');
    if (extra && !base.includes(extra)) return `${base} (${extra})`;
  }
  return base;
}

function isOpenAiReasoningModel(model: string): boolean {
  return /^(o[134]($|[-._])|gpt-5($|[-._]))/i.test(model.trim());
}

export interface AiCompletionRequest {
  type: AiProviderType;
  baseUrl?: string;
  model: string;
  apiKey?: string | null;
  systemPrompt?: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  disableThinking?: boolean;
}

export async function callAiCompletion(req: AiCompletionRequest): Promise<string> {
  const preset = AI_PROVIDER_PRESETS[req.type];
  if (!preset) throw badRequest(`Unsupported AI provider type: ${req.type}`);
  const model = req.model.trim();
  if (!model) throw badRequest('Model ID is required.');
  const baseUrl = resolveBaseUrl(req.type, req.baseUrl);
  if (!baseUrl) throw badRequest('Base URL is required for OpenAI-compatible endpoints.');
  const apiKey = req.apiKey?.trim() || '';
  if (preset.apiKeyRequired && !apiKey) throw badRequest(`An API key is required for ${preset.name}.`);

  const maxTokens = req.maxTokens ?? 4096;
  const systemPrompt = req.systemPrompt?.trim() || '';

  const doFetch = async (url: string, headers: Record<string, string>, payload: Record<string, unknown>) => {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(120_000),
      });
      const rawText = await res.text();
      return { res, rawText };
    } catch (e) {
      throw new HttpError(422, 'ai_network_error', `Could not reach ${preset.name}: ${formatNetworkError(e)}`);
    }
  };

  let res: Response;
  let rawText: string;

  if (req.type === 'gemini') {
    const endpoint = baseUrl.includes(':generateContent')
      ? baseUrl
      : `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
    const isGemini3Plus = /^gemini-([3-9]|\d{2,})/i.test(model);
    const isGemini25 = /^gemini-2\.5/i.test(model);

    // Gemini 3+/4+ (e.g. gemini-4-hydrogen, gemini-3.1-pro) default to HIGH thinking and can loop
    // when temperature is lowered below 1.0. Use LOW thinkingLevel for fast email replies and omit
    // low temperature overrides; Gemini 2.5 uses thinkingBudget instead.
    const defaultThinkingConfig: Record<string, unknown> | null = isGemini3Plus
      ? { thinkingLevel: 'LOW' }
      : req.disableThinking
        ? { thinkingBudget: 128 }
        : isGemini25 && maxTokens <= 2048
          ? { thinkingBudget: Math.max(128, Math.min(512, Math.floor(maxTokens / 2))) }
          : null;

    const buildPayload = (thinkingConfig: Record<string, unknown> | null): Record<string, unknown> => {
      const genConfig: Record<string, unknown> = { maxOutputTokens: maxTokens };
      if (req.temperature !== undefined && !isGemini3Plus) genConfig.temperature = req.temperature;
      if (thinkingConfig) genConfig.thinkingConfig = thinkingConfig;
      return {
        ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
        contents: [{ role: 'user', parts: [{ text: req.userPrompt }] }],
        generationConfig: genConfig,
      };
    };

    ({ res, rawText } = await doFetch(endpoint, headers, buildPayload(defaultThinkingConfig)));
    if (res.status === 400 && defaultThinkingConfig && /thinking/i.test(rawText)) {
      ({ res, rawText } = await doFetch(endpoint, headers, buildPayload(null)));
    }
  } else if (req.type === 'anthropic') {
    const endpoint = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`;
    const headers = {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    const buildPayload = (includeTemp: boolean): Record<string, unknown> => ({
      model,
      max_tokens: maxTokens,
      ...(includeTemp && req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: [{ role: 'user', content: req.userPrompt }],
    });
    ({ res, rawText } = await doFetch(endpoint, headers, buildPayload(true)));
    // Newer Claude models (e.g. Opus 4.7+, Sonnet/Haiku 5+) reject non-default temperature with HTTP 400.
    if (res.status === 400 && req.temperature !== undefined && /temperature/i.test(rawText)) {
      ({ res, rawText } = await doFetch(endpoint, headers, buildPayload(false)));
    }
  } else {
    // OpenAI, Z.AI (GLM), and OpenAI-Compatible (Ollama, OpenRouter, Groq, vLLM, etc.)
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const messages: { role: 'system' | 'user'; content: string }[] = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: req.userPrompt });

    let useCompletionTokens = req.type === 'openai';
    let includeTemp = req.temperature !== undefined && !(req.type === 'openai' && isOpenAiReasoningModel(model));
    let includeThinkingOff = !!(req.disableThinking && req.type === 'zai' && /^glm-(4\.[5-9]|[5-9])/i.test(model));

    const buildPayload = (): Record<string, unknown> => ({
      model,
      messages,
      ...(includeTemp ? { temperature: req.temperature } : {}),
      ...(useCompletionTokens ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      ...(includeThinkingOff ? { thinking: { type: 'disabled' } } : {}),
    });

    ({ res, rawText } = await doFetch(endpoint, headers, buildPayload()));

    // Automatic parameter fallback for strict models (e.g. GPT-5 / o-series via OpenAI-compatible gateways, or Z.AI thinking param).
    if (res.status === 400) {
      let retried = false;
      if (!useCompletionTokens && /max_completion_tokens/i.test(rawText)) {
        useCompletionTokens = true;
        retried = true;
      } else if (useCompletionTokens && /max_completion_tokens/i.test(rawText) && /unknown|unsupported|unrecognized/i.test(rawText)) {
        useCompletionTokens = false;
        retried = true;
      }
      if (includeTemp && /temperature/i.test(rawText)) {
        includeTemp = false;
        retried = true;
      }
      if (includeThinkingOff && /thinking/i.test(rawText)) {
        includeThinkingOff = false;
        retried = true;
      }
      if (retried) {
        ({ res, rawText } = await doFetch(endpoint, headers, buildPayload()));
      }
    }
  }

  if (!res.ok) {
    throw new HttpError(422, 'ai_provider_error', `${preset.name} returned ${extractErrorMessage(res.status, rawText)}`);
  }

  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new HttpError(422, 'ai_invalid_response', `${preset.name} returned invalid JSON.`);
  }

  let output = '';
  let finishHint: string;
  if (req.type === 'gemini') {
    const g = data as {
      candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
      promptFeedback?: { blockReason?: string };
    };
    const parts = g.candidates?.[0]?.content?.parts ?? [];
    output = parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    finishHint = g.candidates?.[0]?.finishReason || g.promptFeedback?.blockReason || '';
  } else if (req.type === 'anthropic') {
    const a = data as { stop_reason?: string; content?: { type?: string; text?: string }[] };
    output = (a.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
    finishHint = a.stop_reason || '';
  } else {
    const o = data as {
      choices?: {
        finish_reason?: string;
        message?: {
          content?: string | { type?: string; text?: string }[] | null;
          reasoning_content?: string | null;
        };
      }[];
    };
    const choice = o.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string') {
      output = content;
    } else if (Array.isArray(content)) {
      output = content
        .filter((p) => typeof p.text === 'string')
        .map((p) => p.text)
        .join('');
    }
    finishHint = choice?.finish_reason || (choice?.message?.reasoning_content ? 'reasoning_only' : '');
  }

  const cleaned = stripReasoningTags(output);
  if (!cleaned) {
    const detail = finishHint ? ` (${finishHint} — try increasing Max output tokens)` : '';
    throw new HttpError(422, 'ai_empty_response', `${preset.name} returned an empty response${detail}.`);
  }
  return cleaned;
}

export interface AiModelInfo {
  id: string;
  label?: string;
}

const NON_CHAT_OPENAI_MODEL =
  /(embedding|whisper|tts-|dall-e|moderation|sora|babbage|davinci|transcribe|realtime|-audio|image-|search-preview|codex-mini)/i;
const NON_TEXT_GEMINI_MODEL = /(embedding|imagen|veo|aqa|tts|robotics|native-audio)/i;

function dedupeModels(items: AiModelInfo[]): AiModelInfo[] {
  const seen = new Set<string>();
  const out: AiModelInfo[] = [];
  for (const item of items) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(item.label && item.label !== id ? { id, label: item.label } : { id });
  }
  return out;
}

export async function fetchProviderModels(type: AiProviderType, baseUrl?: string, apiKey?: string): Promise<AiModelInfo[]> {
  const preset = AI_PROVIDER_PRESETS[type];
  if (!preset) throw badRequest(`Unsupported AI provider type: ${type}`);
  const url = resolveBaseUrl(type, baseUrl)
    .replace(/\/chat\/completions$/, '')
    .replace(/\/messages$/, '');
  if (!url) throw badRequest('Enter a Base URL first.');
  const key = apiKey?.trim() || '';
  if (preset.apiKeyRequired && !key) throw badRequest(`Enter an API key to probe ${preset.name} models.`);

  const signal = AbortSignal.timeout(15_000);

  if (type === 'gemini') {
    const collected: { id: string; label?: string; methods?: string[] }[] = [];
    let pageToken = '';
    for (let page = 0; page < 3; page++) {
      const qs = new URLSearchParams({ pageSize: '100' });
      if (pageToken) qs.set('pageToken', pageToken);
      let res: Response;
      try {
        res = await fetch(`${url}/models?${qs.toString()}`, {
          headers: { 'x-goog-api-key': key },
          signal,
        });
      } catch (e) {
        throw new HttpError(422, 'ai_network_error', `Could not reach ${preset.name}: ${formatNetworkError(e)}`);
      }
      const text = await res.text();
      if (!res.ok) throw new HttpError(422, 'ai_models_error', `Could not list Gemini models: ${extractErrorMessage(res.status, text)}`);
      const json = JSON.parse(text) as {
        models?: { name?: string; displayName?: string; supportedGenerationMethods?: string[] }[];
        nextPageToken?: string;
      };
      for (const m of json.models ?? []) {
        const rawName = typeof m.name === 'string' ? m.name : '';
        const id = rawName.replace(/^models\//, '');
        if (!id) continue;
        collected.push({ id, label: m.displayName?.trim() || undefined, methods: m.supportedGenerationMethods });
      }
      if (!json.nextPageToken) break;
      pageToken = json.nextPageToken;
    }

    const genCapable = collected.filter((m) => !m.methods || m.methods.includes('generateContent'));
    const textModels = genCapable.filter((m) => !NON_TEXT_GEMINI_MODEL.test(m.id));
    const chosen = textModels.length ? textModels : genCapable.length ? genCapable : collected;

    // Put higher Gemini versions first, preferring clean aliases over dated/exp snapshots.
    chosen.sort((a, b) => {
      const verA = parseFloat(a.id.match(/gemini-(\d+(?:\.\d+)?)/i)?.[1] ?? '0');
      const verB = parseFloat(b.id.match(/gemini-(\d+(?:\.\d+)?)/i)?.[1] ?? '0');
      if (verA !== verB) return verB - verA;
      const snapA = /-(exp|preview|00\d|\d{2}-\d{2})/i.test(a.id) ? 1 : 0;
      const snapB = /-(exp|preview|00\d|\d{2}-\d{2})/i.test(b.id) ? 1 : 0;
      if (snapA !== snapB) return snapA - snapB;
      return a.id.localeCompare(b.id);
    });
    return dedupeModels(chosen);
  }

  if (type === 'anthropic') {
    let res: Response;
    try {
      res = await fetch(`${url}/models?limit=100`, {
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
        },
        signal,
      });
    } catch (e) {
      throw new HttpError(422, 'ai_network_error', `Could not reach ${preset.name}: ${formatNetworkError(e)}`);
    }
    const text = await res.text();
    if (!res.ok) throw new HttpError(422, 'ai_models_error', `Could not list Anthropic models: ${extractErrorMessage(res.status, text)}`);
    const json = JSON.parse(text) as { data?: { id?: string; display_name?: string }[] };
    // Anthropic returns models newest-first.
    return dedupeModels(
      (json.data ?? [])
        .filter((m): m is { id: string; display_name?: string } => typeof m.id === 'string' && m.id.length > 0)
        .map((m) => ({ id: m.id, label: m.display_name?.trim() || undefined })),
    );
  }

  // OpenAI, Z.AI (GLM), and OpenAI-Compatible endpoints
  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  let res: Response;
  try {
    res = await fetch(`${url}/models`, { headers, signal });
  } catch (e) {
    throw new HttpError(422, 'ai_network_error', `Could not reach ${preset.name}: ${formatNetworkError(e)}`);
  }
  const text = await res.text();
  if (!res.ok) throw new HttpError(422, 'ai_models_error', `Could not list models: ${extractErrorMessage(res.status, text)}`);
  const json = JSON.parse(text) as {
    data?: { id?: string; name?: string; created?: number }[];
    models?: { id?: string; name?: string; created?: number }[];
  };
  const raw = (json.data ?? json.models ?? [])
    .map((m) => ({
      id: typeof m.id === 'string' && m.id ? m.id : typeof m.name === 'string' ? m.name : '',
      label: typeof m.name === 'string' && m.name && m.name !== m.id ? m.name : undefined,
      created: typeof m.created === 'number' ? m.created : 0,
    }))
    .filter((m) => m.id);

  let list = raw;
  if (type === 'openai') {
    const chatOnly = raw.filter((m) => !NON_CHAT_OPENAI_MODEL.test(m.id));
    if (chatOnly.length) list = chatOnly;
  }

  if (list.some((m) => m.created > 0)) {
    list.sort((a, b) => b.created - a.created || a.id.localeCompare(b.id));
  } else {
    list.sort((a, b) => a.id.localeCompare(b.id));
  }

  return dedupeModels(list);
}

// Provider CRUD ------------------------------------------------------------------------------------

export async function listAiProviders(db: D1Database): Promise<AiProviderSummary[]> {
  const rows = await all<AiProviderRow>(db, 'SELECT * FROM ai_providers ORDER BY is_default DESC, created_at ASC');
  return rows.map(toProviderSummary);
}

export async function getAiProvider(db: D1Database, id: number): Promise<AiProviderRow> {
  const row = await first<AiProviderRow>(db, 'SELECT * FROM ai_providers WHERE id = ?', id);
  if (!row) throw notFound('AI provider not found.');
  return row;
}

export async function createAiProvider(env: Env, user: Pick<SessionUser, 'id'>, input: AiProviderInput): Promise<AiProviderSummary> {
  const preset = AI_PROVIDER_PRESETS[input.type];
  if (!preset) throw badRequest('Unknown AI provider type.');
  const baseUrl = resolveBaseUrl(input.type, input.baseUrl);
  if (!baseUrl) throw badRequest('Base URL is required.');
  if (preset.apiKeyRequired && !input.apiKey?.trim()) throw badRequest(`An API key is required for ${preset.name}.`);

  const existingCount = await first<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM ai_providers');
  const isDefault = input.isDefault ?? (existingCount?.n ?? 0) === 0;
  const apiKeyEnc = input.apiKey?.trim() ? await encrypt(env, input.apiKey.trim()) : null;
  const id = newId();
  const now = Date.now();

  const stmts: D1PreparedStatement[] = [];
  if (isDefault) stmts.push(env.DB.prepare('UPDATE ai_providers SET is_default = 0'));
  stmts.push(
    env.DB.prepare(
      `INSERT INTO ai_providers (id, name, type, base_url, model, api_key_enc, is_default, temperature, max_tokens, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      input.name.trim() || preset.name,
      input.type,
      baseUrl,
      input.model.trim(),
      apiKeyEnc,
      isDefault ? 1 : 0,
      input.temperature ?? 0.4,
      input.maxTokens ?? 4096,
      user.id,
      now,
      now,
    ),
  );
  await env.DB.batch(stmts);
  return toProviderSummary(await getAiProvider(env.DB, id));
}

export async function updateAiProvider(env: Env, id: number, patch: Partial<AiProviderInput>): Promise<AiProviderSummary> {
  const existing = await getAiProvider(env.DB, id);
  const type = patch.type ?? existing.type;
  const baseUrl = patch.baseUrl !== undefined ? resolveBaseUrl(type, patch.baseUrl) : existing.base_url;
  const apiKeyEnc =
    patch.apiKey !== undefined
      ? patch.apiKey.trim()
        ? await encrypt(env, patch.apiKey.trim())
        : null
      : existing.api_key_enc;
  const isDefault = patch.isDefault !== undefined ? patch.isDefault : !!existing.is_default;
  const now = Date.now();

  const stmts: D1PreparedStatement[] = [];
  if (isDefault) stmts.push(env.DB.prepare('UPDATE ai_providers SET is_default = 0 WHERE id != ?').bind(id));
  stmts.push(
    env.DB.prepare(
      `UPDATE ai_providers
          SET name = ?, type = ?, base_url = ?, model = ?, api_key_enc = ?, is_default = ?, temperature = ?, max_tokens = ?, updated_at = ?
        WHERE id = ?`,
    ).bind(
      (patch.name ?? existing.name).trim(),
      type,
      baseUrl,
      (patch.model ?? existing.model).trim(),
      apiKeyEnc,
      isDefault ? 1 : 0,
      patch.temperature ?? existing.temperature,
      patch.maxTokens ?? existing.max_tokens,
      now,
      id,
    ),
  );
  await env.DB.batch(stmts);
  return toProviderSummary(await getAiProvider(env.DB, id));
}

export async function deleteAiProvider(db: D1Database, id: number): Promise<void> {
  const existing = await getAiProvider(db, id);
  await run(db, 'DELETE FROM ai_providers WHERE id = ?', id);
  if (existing.is_default) {
    const next = await first<{ id: number }>(db, 'SELECT id FROM ai_providers ORDER BY created_at ASC LIMIT 1');
    if (next) await run(db, 'UPDATE ai_providers SET is_default = 1 WHERE id = ?', next.id);
  }
}

// Custom Prompts CRUD (ThunderAI-style) ------------------------------------------------------------

async function ensureStarterPrompts(db: D1Database, userId: number): Promise<void> {
  const seedKey = `ai.prompts_seeded.${userId}`;
  const seeded = await first<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', seedKey);
  if (seeded) return;

  const existing = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM ai_prompts WHERE user_id = ?', userId);
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [
    db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind(seedKey, '1', now),
  ];
  if ((existing?.n ?? 0) === 0) {
    DEFAULT_AI_PROMPTS.forEach((p, idx) => {
      stmts.push(
        db
          .prepare(
            `INSERT INTO ai_prompts (id, user_id, name, description, system_prompt, prompt_template, scope, ask_input, input_label, provider_id, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          )
          .bind(newId(), userId, p.name, p.description, p.systemPrompt, p.promptTemplate, p.scope, p.askInput ? 1 : 0, p.inputLabel, idx, now, now),
      );
    });
  }
  await db.batch(stmts);
}

export async function listAiPrompts(db: D1Database, user: Pick<SessionUser, 'id' | 'role'>): Promise<AiPromptSummary[]> {
  await ensureStarterPrompts(db, user.id);
  const rows = await all<AiPromptRow>(
    db,
    'SELECT * FROM ai_prompts WHERE user_id = ? OR user_id IS NULL ORDER BY (user_id IS NULL) ASC, sort_order ASC, id ASC',
    user.id,
  );
  return rows.map((r) => toPromptSummary(r, user));
}

export async function createAiPrompt(db: D1Database, user: Pick<SessionUser, 'id' | 'role'>, input: AiPromptInput): Promise<AiPromptSummary> {
  const shared = !!input.shared;
  if (shared && !isAdmin(user)) throw forbidden('Only admins can create shared prompts.');
  const id = newId();
  const now = Date.now();
  await run(
    db,
    `INSERT INTO ai_prompts (id, user_id, name, description, system_prompt, prompt_template, scope, ask_input, input_label, provider_id, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    shared ? null : user.id,
    input.name.trim(),
    (input.description ?? '').trim(),
    (input.systemPrompt ?? '').trim(),
    input.promptTemplate.trim(),
    input.scope ?? 'both',
    input.askInput ? 1 : 0,
    (input.inputLabel ?? '').trim(),
    input.providerId ?? null,
    input.sortOrder ?? 100,
    now,
    now,
  );
  const row = await first<AiPromptRow>(db, 'SELECT * FROM ai_prompts WHERE id = ?', id);
  if (!row) throw notFound('Prompt not found.');
  return toPromptSummary(row, user);
}

export async function updateAiPrompt(
  db: D1Database,
  user: Pick<SessionUser, 'id' | 'role'>,
  id: number,
  patch: Partial<AiPromptInput>,
): Promise<AiPromptSummary> {
  const existing = await first<AiPromptRow>(db, 'SELECT * FROM ai_prompts WHERE id = ?', id);
  if (!existing) throw notFound('Prompt not found.');
  const currentlyShared = existing.user_id === null;
  if (currentlyShared ? !isAdmin(user) : existing.user_id !== user.id) {
    throw forbidden('You cannot edit this prompt.');
  }
  const nextShared = patch.shared !== undefined ? patch.shared : currentlyShared;
  if (nextShared && !isAdmin(user)) throw forbidden('Only admins can share prompts.');
  const now = Date.now();
  await run(
    db,
    `UPDATE ai_prompts
        SET user_id = ?, name = ?, description = ?, system_prompt = ?, prompt_template = ?,
            scope = ?, ask_input = ?, input_label = ?, provider_id = ?, sort_order = ?, updated_at = ?
      WHERE id = ?`,
    nextShared ? null : (existing.user_id ?? user.id),
    (patch.name ?? existing.name).trim(),
    (patch.description ?? existing.description).trim(),
    (patch.systemPrompt ?? existing.system_prompt).trim(),
    (patch.promptTemplate ?? existing.prompt_template).trim(),
    patch.scope ?? existing.scope,
    patch.askInput !== undefined ? (patch.askInput ? 1 : 0) : existing.ask_input,
    (patch.inputLabel ?? existing.input_label).trim(),
    patch.providerId !== undefined ? patch.providerId : existing.provider_id,
    patch.sortOrder ?? existing.sort_order,
    now,
    id,
  );
  const updated = await first<AiPromptRow>(db, 'SELECT * FROM ai_prompts WHERE id = ?', id);
  if (!updated) throw notFound('Prompt not found.');
  return toPromptSummary(updated, user);
}

export async function deleteAiPrompt(db: D1Database, user: Pick<SessionUser, 'id' | 'role'>, id: number): Promise<void> {
  const existing = await first<AiPromptRow>(db, 'SELECT * FROM ai_prompts WHERE id = ?', id);
  if (!existing) throw notFound('Prompt not found.');
  if (existing.user_id === null ? !isAdmin(user) : existing.user_id !== user.id) {
    throw forbidden('You cannot delete this prompt.');
  }
  await run(db, 'DELETE FROM ai_prompts WHERE id = ?', id);
}

// Prompt rendering + generation --------------------------------------------------------------------

export interface PromptContextVars {
  sender: string;
  subject: string;
  emailBody: string;
  draft: string;
  instructions: string;
  myName: string;
  myEmail: string;
}

export function renderPromptTemplate(template: string, vars: PromptContextVars): string {
  const hasEmailPlaceholder = /\{\{\s*email_body\s*\}\}|\{%\s*mail_text_body\s*%\}/i.test(template);
  const hasDraftPlaceholder = /\{\{\s*draft\s*\}\}|\{%\s*current_draft\s*%\}/i.test(template);
  const hasInstructionsPlaceholder = /\{\{\s*instructions\s*\}\}|\{%\s*additional_text(?::[^%]+)?\s*%\}/i.test(template);

  let rendered = template
    .replace(/\{\{\s*sender\s*\}\}|\{%\s*author\s*%\}/gi, vars.sender || 'the sender')
    .replace(/\{\{\s*subject\s*\}\}|\{%\s*mail_subject\s*%\}/gi, vars.subject || '(no subject)')
    .replace(/\{\{\s*email_body\s*\}\}|\{%\s*mail_text_body\s*%\}/gi, vars.emailBody || '(no email body)')
    .replace(/\{\{\s*draft\s*\}\}|\{%\s*current_draft\s*%\}/gi, vars.draft || '(empty draft)')
    .replace(/\{\{\s*instructions\s*\}\}|\{%\s*additional_text(?::[^%]+)?\s*%\}/gi, vars.instructions || '(none)')
    .replace(/\{\{\s*my_name\s*\}\}/gi, vars.myName || '')
    .replace(/\{\{\s*my_email\s*\}\}/gi, vars.myEmail || '');

  // If the user wrote a plain-English custom prompt without explicit placeholders, append the
  // relevant email context cleanly so every custom prompt works out of the box.
  const extras: string[] = [];
  if (!hasInstructionsPlaceholder && vars.instructions.trim()) {
    extras.push(`Additional instructions:\n${vars.instructions.trim()}`);
  }
  if (!hasEmailPlaceholder && vars.emailBody.trim()) {
    extras.push(`Email being replied to:\nFrom: ${vars.sender}\nSubject: ${vars.subject}\n\n${vars.emailBody.trim()}`);
  }
  if (!hasDraftPlaceholder && vars.draft.trim()) {
    extras.push(`Current draft:\n${vars.draft.trim()}`);
  }
  if (extras.length) {
    rendered = `${rendered.trim()}\n\n---\n\n${extras.join('\n\n')}`;
  }
  return rendered;
}

export interface GenerateReplyInput {
  promptId?: number | null;
  customPrompt?: string;
  providerId?: number | null;
  replyToMessageId?: number | null;
  subject?: string;
  fromEmail?: string;
  draftText?: string;
  additionalInput?: string;
}

const DEFAULT_SYSTEM_PROMPT =
  'You are an expert email writing assistant. Write clear, natural email text ready to send. Output ONLY the email body text (no Subject line, no markdown code blocks, no preamble or explanation).';

export async function generateAiReply(
  env: Env,
  user: SessionUser,
  input: GenerateReplyInput,
): Promise<{ text: string; providerName: string; model: string }> {
  let promptRow: AiPromptRow | null = null;
  if (input.promptId) {
    promptRow = await first<AiPromptRow>(
      env.DB,
      'SELECT * FROM ai_prompts WHERE id = ? AND (user_id = ? OR user_id IS NULL)',
      input.promptId,
      user.id,
    );
    if (!promptRow) throw notFound('Custom prompt not found.');
  }

  const template = promptRow?.prompt_template || input.customPrompt?.trim() || '';
  if (!template) throw badRequest('Choose a saved prompt or enter custom instructions.');

  // Resolve provider: explicit override -> prompt override -> default -> first available
  const chosenProviderId = input.providerId ?? promptRow?.provider_id ?? null;
  let provider: AiProviderRow | null = null;
  if (chosenProviderId) {
    provider = await first<AiProviderRow>(env.DB, 'SELECT * FROM ai_providers WHERE id = ?', chosenProviderId);
  }
  if (!provider) {
    provider = await first<AiProviderRow>(env.DB, 'SELECT * FROM ai_providers ORDER BY is_default DESC, created_at ASC LIMIT 1');
  }
  if (!provider) {
    throw new HttpError(409, 'no_ai_provider', 'No AI provider is configured yet. Add Gemini, Anthropic, OpenAI, or Z.AI GLM in Settings → AI Assistant.');
  }

  let sender = '';
  let subject = (input.subject ?? '').trim();
  let emailBody = '';

  if (input.replyToMessageId) {
    await assertMessage(env.DB, user, input.replyToMessageId);
    const msg = await first<{
      from_name: string;
      from_addr: string;
      subject: string;
      text: string;
    }>(
      env.DB,
      `SELECT m.from_name, m.from_addr, m.subject, COALESCE(b.text, m.snippet) AS text
         FROM messages m
         LEFT JOIN message_bodies b ON b.message_id = m.id
        WHERE m.id = ?`,
      input.replyToMessageId,
    );
    if (msg) {
      sender = msg.from_name ? `${msg.from_name} <${msg.from_addr}>` : msg.from_addr;
      if (!subject) subject = msg.subject;
      // Cap very long email threads to keep token usage reasonable and fast.
      emailBody = (msg.text ?? '').slice(0, 12_000);
    }
  }

  const userPrompt = renderPromptTemplate(template, {
    sender,
    subject,
    emailBody,
    draft: (input.draftText ?? '').slice(0, 8_000),
    instructions: (input.additionalInput ?? '').trim(),
    myName: user.name || user.email.split('@')[0],
    myEmail: input.fromEmail || user.email,
  });

  const apiKey = provider.api_key_enc ? await decrypt(env, provider.api_key_enc) : null;
  const text = await callAiCompletion({
    type: provider.type,
    baseUrl: provider.base_url,
    model: provider.model,
    apiKey,
    systemPrompt: promptRow?.system_prompt || DEFAULT_SYSTEM_PROMPT,
    userPrompt,
    temperature: provider.temperature,
    maxTokens: provider.max_tokens,
  });

  return { text, providerName: provider.name, model: provider.model };
}
