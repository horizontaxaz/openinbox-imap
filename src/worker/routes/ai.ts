// AI Reply Assistant routes (/api/ai/*):
//   - Provider management (admin/owner) with encrypted API keys, test call, and model listing
//   - ThunderAI-style custom prompt CRUD (per-user + optional admin shared prompts)
//   - Reply/draft generation endpoint
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppBindings } from '../types';
import { body, intParam } from '../lib/validate';
import { currentUser, requireAdmin } from '../auth/middleware';
import { decrypt } from '../lib/crypto';
import { AI_PROMPT_PLACEHOLDERS, AI_PROVIDER_PRESET_LIST } from '../../shared/ai-presets';
import {
  callAiCompletion,
  createAiPrompt,
  createAiProvider,
  deleteAiPrompt,
  deleteAiProvider,
  fetchProviderModels,
  generateAiReply,
  getAiProvider,
  listAiPrompts,
  listAiProviders,
  updateAiPrompt,
  updateAiProvider,
} from '../services/ai';

const providerTypeEnum = z.enum(['gemini', 'anthropic', 'openai', 'zai', 'openai_compatible']);
const scopeEnum = z.enum(['reply', 'compose', 'both']);

const providerCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  type: providerTypeEnum,
  baseUrl: z.string().trim().max(500).optional(),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().max(1000).optional(),
  isDefault: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(64).max(32768).optional(),
});

const providerUpdateSchema = providerCreateSchema.partial();

const providerTestSchema = z.object({
  providerId: z.number().int().positive().optional(),
  type: providerTypeEnum,
  baseUrl: z.string().trim().max(500).optional(),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().max(1000).optional(),
});

const modelsListSchema = z.object({
  providerId: z.number().int().positive().optional(),
  type: providerTypeEnum,
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().max(1000).optional(),
});

const promptCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(300).optional(),
  systemPrompt: z.string().trim().max(4000).optional(),
  promptTemplate: z.string().trim().min(1).max(12_000),
  scope: scopeEnum.optional(),
  askInput: z.boolean().optional(),
  inputLabel: z.string().trim().max(120).optional(),
  providerId: z.number().int().positive().nullable().optional(),
  shared: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});

const promptUpdateSchema = promptCreateSchema.partial();

const generateSchema = z.object({
  promptId: z.number().int().positive().nullable().optional(),
  customPrompt: z.string().trim().max(12_000).optional(),
  providerId: z.number().int().positive().nullable().optional(),
  replyToMessageId: z.number().int().positive().nullable().optional(),
  subject: z.string().max(500).optional(),
  fromEmail: z.string().max(254).optional(),
  draftText: z.string().max(20_000).optional(),
  additionalInput: z.string().max(4000).optional(),
});

export const ai = new Hono<AppBindings>();

ai.get('/presets', (c) =>
  c.json({
    providers: AI_PROVIDER_PRESET_LIST,
    placeholders: AI_PROMPT_PLACEHOLDERS,
  }),
);

ai.get('/providers', async (c) => c.json(await listAiProviders(c.env.DB)));

ai.post('/providers/test', requireAdmin, async (c) => {
  const input = await body(c, providerTestSchema);
  let apiKey = input.apiKey?.trim() || '';
  if (!apiKey && input.providerId) {
    const existing = await getAiProvider(c.env.DB, input.providerId);
    if (existing.api_key_enc) apiKey = await decrypt(c.env, existing.api_key_enc);
  }
  try {
    const reply = await callAiCompletion({
      type: input.type,
      baseUrl: input.baseUrl,
      model: input.model,
      apiKey,
      systemPrompt: 'Reply concisely.',
      userPrompt: 'Reply with OK.',
      maxTokens: 4096,
      disableThinking: true,
    });
    return c.json({ ok: true, preview: reply.slice(0, 120) });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return c.json({ ok: false, error: message });
  }
});

ai.post('/providers/models', requireAdmin, async (c) => {
  const input = await body(c, modelsListSchema);
  let apiKey = input.apiKey?.trim() || '';
  if (!apiKey && input.providerId) {
    const existing = await getAiProvider(c.env.DB, input.providerId);
    if (existing.api_key_enc) apiKey = await decrypt(c.env, existing.api_key_enc);
  }
  const items = await fetchProviderModels(input.type, input.baseUrl, apiKey);
  return c.json({ models: items.map((m) => m.id), items });
});

ai.post('/providers', requireAdmin, async (c) => {
  const input = await body(c, providerCreateSchema);
  return c.json(await createAiProvider(c.env, currentUser(c), input), 201);
});

ai.patch('/providers/:id', requireAdmin, async (c) => {
  const input = await body(c, providerUpdateSchema);
  return c.json(await updateAiProvider(c.env, intParam(c, 'id'), input));
});

ai.delete('/providers/:id', requireAdmin, async (c) => {
  await deleteAiProvider(c.env.DB, intParam(c, 'id'));
  return c.json({ ok: true });
});

ai.get('/prompts', async (c) => c.json(await listAiPrompts(c.env.DB, currentUser(c))));

ai.post('/prompts', async (c) => {
  const input = await body(c, promptCreateSchema);
  return c.json(await createAiPrompt(c.env.DB, currentUser(c), input), 201);
});

ai.patch('/prompts/:id', async (c) => {
  const input = await body(c, promptUpdateSchema);
  return c.json(await updateAiPrompt(c.env.DB, currentUser(c), intParam(c, 'id'), input));
});

ai.delete('/prompts/:id', async (c) => {
  await deleteAiPrompt(c.env.DB, currentUser(c), intParam(c, 'id'));
  return c.json({ ok: true });
});

ai.post('/generate', async (c) => {
  const input = await body(c, generateSchema);
  return c.json(await generateAiReply(c.env, currentUser(c), input));
});
