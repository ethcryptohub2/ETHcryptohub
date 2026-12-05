import type { Provider, ProviderId } from './gateway';
import { normalizeProviderId } from './provider-id';
import {
  createProviderTransport,
  type ProviderUsage,
} from './provider-transport';
import { runtimeCostMicros } from './runtime-cost';

export type RuntimeProviderRow = {
  id: unknown;
  provider_type: string;
  api_base_url: string;
  model_name: string;
  api_version: string;
  enabled: boolean;
  priority: number;
  timeout_ms: number;
  cooldown_ms: number;
  failures_before_open: number;
  daily_request_limit: number;
  daily_token_limit: number;
  is_free_tier: boolean;
  free_eligibility_verified: boolean;
  monthly_cost_limit_usd: string | number;
  max_output_tokens: number;
};

const supported = new Set<ProviderId>([
  'OPENAI', 'GEMINI', 'DEEPSEEK',
  'GROQ', 'OPENROUTER', 'NARAROUTER', 'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM',
]);

function isProviderId(value: string): value is ProviderId {
  return supported.has(value as ProviderId);
}

export function buildRuntimeProvider(
  row: RuntimeProviderRow,
  apiKey: string,
  rawCost: string,
  options: {
    enabled: () => boolean;
    fetcher?: typeof fetch;
    maxOutputTokens?: number;
    timeoutMs?: number;
    allowPaid?: boolean;
    freeUseAuthorized?: boolean;
  },
): Provider | null {
  if (!options.enabled() || row.enabled !== true ||
      !isProviderId(row.provider_type) ||
      !row.model_name.trim()) return null;

  const freeUseAuthorized =
    options.freeUseAuthorized ??
    (process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true');
  const hasExplicitZeroMonthlyCap =
    row.monthly_cost_limit_usd !== '' &&
    row.monthly_cost_limit_usd !== null &&
    row.monthly_cost_limit_usd !== undefined &&
    Number(row.monthly_cost_limit_usd) === 0;
  const zeroCostFree =
    row.is_free_tier &&
    row.free_eligibility_verified &&
    hasExplicitZeroMonthlyCap &&
    freeUseAuthorized;
  if ((rawCost === '0.0000' || options.allowPaid === false) && !zeroCostFree) {
    return null;
  }
  const cost = zeroCostFree ? 0 : runtimeCostMicros(rawCost);
  if (cost === null) return null;

  const monthly = Math.round(
    Number(row.monthly_cost_limit_usd) * 1000000,
  );

  const daily = row.daily_request_limit * cost;
  const maxOutputTokens = options.maxOutputTokens === undefined
    ? row.max_output_tokens
    : Math.min(row.max_output_tokens, options.maxOutputTokens);
  const timeoutMs = options.timeoutMs === undefined
    ? row.timeout_ms
    : Math.min(row.timeout_ms, options.timeoutMs);

  const integers = [
    row.priority, row.timeout_ms, row.cooldown_ms,
    row.failures_before_open, row.daily_request_limit,
  ];

  if (integers.some(n => !Number.isSafeInteger(n) || n < 1) ||
      !Number.isSafeInteger(row.daily_token_limit) ||
      !Number.isSafeInteger(maxOutputTokens) ||
      row.daily_token_limit < maxOutputTokens ||
      maxOutputTokens < 1 ||
      maxOutputTokens > 8192 ||
      !Number.isSafeInteger(monthly) ||
      !Number.isSafeInteger(daily) ||
      monthly < cost ||
      row.priority > 100 ||
      timeoutMs < 1000 ||
      timeoutMs > 60000 ||
      row.cooldown_ms < 100 ||
      row.cooldown_ms > 60000 ||
      row.failures_before_open > 20 ||
      row.daily_request_limit > 10000) return null;

  try {
    const configurationId = normalizeProviderId(row.id);
    let lastUsage: ProviderUsage | null = null;

    const request = createProviderTransport({
      type: row.provider_type,
      baseUrl: row.api_base_url,
      apiKey,
      model: row.model_name,
      apiVersion: row.api_version,
      maxOutputTokens,
      allowedOrigins: process.env.SMARTEXIT_AI_ALLOWED_ORIGINS ?? '',
    }, {
      ...options,
      onUsage: usage => { lastUsage = usage; },
    });

    return {
      id: row.provider_type,
      configurationId,
      model: row.model_name,
      enabled: true,
      priority: row.priority,
      timeoutMs,
      cooldownMs: row.cooldown_ms,
      failuresBeforeOpen: row.failures_before_open,
      dailyRequestLimit: row.daily_request_limit,
      dailyCostMicros: Math.min(daily, monthly),
      monthlyCostMicros: monthly,
      requestCostMicros: cost,
      freeEligibilityVerified: zeroCostFree,
      request,
      consumeUsage: () => {
        const usage = lastUsage;
        lastUsage = null;
        return usage;
      },
    };
  } catch {
    return null;
  }
}