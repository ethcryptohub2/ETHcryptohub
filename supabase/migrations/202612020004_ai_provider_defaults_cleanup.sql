BEGIN;

-- Normalize legacy seeded provider labels that referenced deprecated model families
-- (only for untouched seeded rows; preserves any Admin-created or Admin-edited rows).
UPDATE public.ai_provider_configs
   SET provider_name = CASE
         WHEN id = 1 AND provider_name = 'OpenAI GPT-4o' THEN 'OpenAI'
         WHEN id = 2 AND provider_name = 'Google Gemini 1.5' THEN 'Google Gemini'
         WHEN id = 4 AND provider_name = 'Groq Llama3' THEN 'Groq'
         WHEN id = 5 AND provider_name = 'OpenRouter Claude' THEN 'OpenRouter'
         ELSE provider_name
       END,
       updated_at = NOW()
 WHERE updated_by_user_id IS NULL
   AND provider_name IN (
     'OpenAI GPT-4o',
     'Google Gemini 1.5',
     'Groq Llama3',
     'OpenRouter Claude'
   );

COMMIT;
