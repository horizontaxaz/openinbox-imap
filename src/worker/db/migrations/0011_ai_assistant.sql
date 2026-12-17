-- AI reply assistant: encrypted provider credentials (Gemini, Anthropic, OpenAI, Z.AI GLM,
-- OpenAI-compatible) and ThunderAI-style saved custom prompts.

CREATE TABLE ai_providers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('gemini', 'anthropic', 'openai', 'zai', 'openai_compatible')),
  base_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  api_key_enc TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  temperature REAL NOT NULL DEFAULT 0.4,
  max_tokens INTEGER NOT NULL DEFAULT 1024,
  created_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE ai_prompts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  prompt_template TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'both' CHECK (scope IN ('reply', 'compose', 'both')),
  ask_input INTEGER NOT NULL DEFAULT 0,
  input_label TEXT NOT NULL DEFAULT '',
  provider_id INTEGER REFERENCES ai_providers (id) ON DELETE SET NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ai_prompts_user ON ai_prompts (user_id, sort_order, id);
