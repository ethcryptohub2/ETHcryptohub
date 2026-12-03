BEGIN;

ALTER TABLE public.ai_provider_configs
  DROP CONSTRAINT IF EXISTS ai_provider_type_check;

ALTER TABLE public.ai_provider_configs
  ADD CONSTRAINT ai_provider_type_check
  CHECK (provider_type IN (
    'OPENAI', 'GEMINI', 'DEEPSEEK', 'GROQ', 'OPENROUTER',
    'NARAROUTER', 'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM'
  ));

COMMIT;
