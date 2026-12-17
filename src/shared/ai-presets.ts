// Preset AI provider configurations and ThunderAI-style prompt placeholders.

export type AiProviderType = 'gemini' | 'anthropic' | 'openai' | 'zai' | 'openai_compatible';
export type AiPromptScope = 'reply' | 'compose' | 'both';

export interface AiProviderPreset {
  id: AiProviderType;
  name: string;
  badge: string;
  accent: string;
  defaultBaseUrl: string;
  baseUrlEditable: boolean;
  apiKeyRequired: boolean;
  supportsModelList: boolean;
  defaultModel: string;
  suggestedModels: string[];
  docsUrl?: string;
  note: string;
}

export const AI_PROVIDER_PRESETS: Record<AiProviderType, AiProviderPreset> = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    badge: 'Gemini',
    accent: '#2563eb',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    baseUrlEditable: false,
    apiKeyRequired: true,
    supportsModelList: false,
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite'],
    docsUrl: 'https://aistudio.google.com/apikey',
    note: 'Uses Google Gemini generateContent API. Create a key in Google AI Studio.',
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    badge: 'Anthropic',
    accent: '#d97706',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    baseUrlEditable: false,
    apiKeyRequired: true,
    supportsModelList: false,
    defaultModel: 'claude-sonnet-4-5',
    suggestedModels: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-5'],
    docsUrl: 'https://console.anthropic.com/settings/keys',
    note: 'Uses Anthropic Messages API (v2023-06-01).',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    badge: 'OpenAI',
    accent: '#10b981',
    defaultBaseUrl: 'https://api.openai.com/v1',
    baseUrlEditable: false,
    apiKeyRequired: true,
    supportsModelList: true,
    defaultModel: 'gpt-4.1-mini',
    suggestedModels: ['gpt-4.1-mini', 'gpt-4.1', 'gpt-4o-mini', 'o4-mini'],
    docsUrl: 'https://platform.openai.com/api-keys',
    note: 'Uses OpenAI Chat Completions API.',
  },
  zai: {
    id: 'zai',
    name: 'Z.AI (GLM)',
    badge: 'Z.AI GLM',
    accent: '#7c3aed',
    defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
    baseUrlEditable: true,
    apiKeyRequired: true,
    supportsModelList: true,
    defaultModel: 'glm-4.7',
    suggestedModels: ['glm-4.7', 'glm-4.7-flash', 'glm-5', 'glm-4.6', 'glm-4.5-air'],
    docsUrl: 'https://z.ai/manage-apikey/apikey-list',
    note: 'Official Z.AI GLM endpoint (https://api.z.ai/api/paas/v4). For GLM Coding Plan, you can change Base URL to https://api.z.ai/api/coding/paas/v4.',
  },
  openai_compatible: {
    id: 'openai_compatible',
    name: 'OpenAI-Compatible',
    badge: 'Compatible',
    accent: '#64748b',
    defaultBaseUrl: '',
    baseUrlEditable: true,
    apiKeyRequired: false,
    supportsModelList: true,
    defaultModel: '',
    suggestedModels: [],
    note: 'Works with Ollama (http://host.docker.internal:11434/v1), OpenRouter (https://openrouter.ai/api/v1), Groq, Together, LiteLLM, or vLLM. API key is optional for local servers.',
  },
};

export const AI_PROVIDER_PRESET_LIST: AiProviderPreset[] = [
  AI_PROVIDER_PRESETS.gemini,
  AI_PROVIDER_PRESETS.anthropic,
  AI_PROVIDER_PRESETS.openai,
  AI_PROVIDER_PRESETS.zai,
  AI_PROVIDER_PRESETS.openai_compatible,
];

export interface PromptPlaceholderInfo {
  token: string;
  alias?: string;
  label: string;
  description: string;
}

export const AI_PROMPT_PLACEHOLDERS: PromptPlaceholderInfo[] = [
  { token: '{{sender}}', alias: '{%author%}', label: 'Sender', description: 'Name and email address of the sender you are replying to' },
  { token: '{{subject}}', alias: '{%mail_subject%}', label: 'Subject', description: 'Subject line of the email' },
  { token: '{{email_body}}', alias: '{%mail_text_body%}', label: 'Email body', description: 'Plain text of the email/thread being replied to' },
  { token: '{{draft}}', alias: '{%current_draft%}', label: 'Current draft', description: 'Text you have already written in the composer' },
  { token: '{{instructions}}', alias: '{%additional_text%}', label: 'Quick input', description: 'Extra one-off instructions typed when running the prompt' },
  { token: '{{my_name}}', label: 'My name', description: 'Your display name' },
  { token: '{{my_email}}', label: 'My email', description: 'The From email address' },
];

export const DEFAULT_AI_PROMPTS: {
  name: string;
  description: string;
  systemPrompt: string;
  promptTemplate: string;
  scope: AiPromptScope;
  askInput: boolean;
  inputLabel: string;
}[] = [
  {
    name: 'Draft Reply',
    description: 'Write a clear, helpful reply tailored to your notes.',
    systemPrompt: 'You are an expert email assistant. Write natural, concise email replies ready to send. Output ONLY the email body (no subject line, no markdown code fences, no meta-commentary).',
    promptTemplate:
      'Write a polite, clear reply to {{sender}} regarding "{{subject}}".\n\nMy key points / instructions:\n{{instructions}}\n\nOriginal email:\n{{email_body}}\n\nSign off as {{my_name}}.',
    scope: 'reply',
    askInput: true,
    inputLabel: 'What would you like to say?',
  },
  {
    name: 'Brief & Direct',
    description: 'Short 2–3 sentence professional reply.',
    systemPrompt: 'You write crisp, friendly, ultra-concise email replies (2–3 sentences max). Output ONLY the reply body.',
    promptTemplate:
      'Write a brief, direct reply (2–3 sentences) to {{sender}} about "{{subject}}".\n\nOriginal email:\n{{email_body}}\n\nExtra context (if any): {{instructions}}\n\nSign off briefly as {{my_name}}.',
    scope: 'reply',
    askInput: false,
    inputLabel: 'Optional extra note',
  },
  {
    name: 'Polite Decline',
    description: 'Warmly decline while keeping the relationship positive.',
    systemPrompt: 'You write warm, tactful, respectful email replies. Output ONLY the email body.',
    promptTemplate:
      'Politely decline the request from {{sender}} regarding "{{subject}}". Keep it appreciative, clear, and respectful.\n\nReason or alternative (if provided): {{instructions}}\n\nOriginal email:\n{{email_body}}\n\nSign off as {{my_name}}.',
    scope: 'reply',
    askInput: true,
    inputLabel: 'Reason or alternative (optional)',
  },
  {
    name: 'Polish & Proofread',
    description: 'Improve grammar, clarity, and tone of your current draft.',
    systemPrompt: 'You are an expert editor. Rewrite the user’s draft email to fix grammar, improve flow, and keep their voice intact. Output ONLY the improved email body.',
    promptTemplate:
      'Proofread and polish this email draft. Keep the meaning intact and make it natural and clear.\n\nExtra tone/style instruction (if any): {{instructions}}\n\nDraft:\n{{draft}}',
    scope: 'both',
    askInput: false,
    inputLabel: 'Tone adjustment (optional)',
  },
  {
    name: 'Write from Bullet Points',
    description: 'Turn quick notes into a complete email.',
    systemPrompt: 'You write clear, well-structured emails from short bullet points. Output ONLY the email body.',
    promptTemplate:
      'Turn these notes into a clean, ready-to-send email.\n\nSubject: {{subject}}\nNotes / bullet points:\n{{instructions}}\n\nExisting draft (if any):\n{{draft}}\n\nSign off as {{my_name}}.',
    scope: 'compose',
    askInput: true,
    inputLabel: 'Bullet points or rough notes',
  },
];
