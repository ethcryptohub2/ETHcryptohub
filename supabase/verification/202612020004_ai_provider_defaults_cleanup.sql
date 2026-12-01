SELECT id, provider_name, provider_type, api_base_url, model_name, enabled, daily_token_limit
  FROM public.ai_provider_configs
 ORDER BY id ASC;
