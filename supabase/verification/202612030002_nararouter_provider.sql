SELECT conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.ai_provider_configs'::regclass
  AND conname = 'ai_provider_type_check'
  AND pg_get_constraintdef(oid) LIKE '%NARAROUTER%';

SELECT provider_type, COUNT(*) AS provider_count
FROM public.ai_provider_configs
WHERE provider_type = 'NARAROUTER'
GROUP BY provider_type;
