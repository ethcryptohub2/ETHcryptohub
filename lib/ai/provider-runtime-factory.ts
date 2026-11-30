import type { Provider, ProviderId } from './gateway';
import { normalizeProviderId } from './provider-id';
import { createProviderTransport } from './provider-transport';
import { runtimeCostMicros } from './runtime-cost';

export type RuntimeProviderRow = {
  id: unknown;
  provider_type: string;
  api_base_url: string;
  model_name: string;
  enabled: boolean;
  priority: number;
  timeout_ms: number;
  cooldown_ms: number;
  failures_before_open: number;
  daily_request_limit: number;
  monthly_cost_limit_usd: string | number;
};

const supported = new Set<string>([
  'OPENAI', 'GEMINI', 'DEEPSEEK',
  'GROQ', 'OPENROUTER',
]);

export function buildRuntimeProvider(
  row: RuntimeProviderRow,
  apiKey: string,
  rawCost: string,
  options: {
    enabled: () => boolean;
    fetcher?: typeof fetch;
  },
): Provider | null {
  if (!options.enabled() || row.enabled !== true ||
      !supported.has(row.provider_type)) return null;

  const cost = runtimeCostMicros(rawCost);
  if (cost === null) return null;

  const monthly = Math.round(
    Number(row.monthly_cost_limit_usd) * 1000000,
  );

  const daily = row.daily_request_limit * cost;

  const integers = [
    row.priority, row.timeout_ms, row.cooldown_ms,
    row.failures_before_open, row.daily_request_limit,
    monthly, daily,
  ];

  if (integers.some(n => !Number.isSafeInteger(n) || n < 1) ||
      row.priority > 100 ||
      row.timeout_ms < 1000 ||
      row.timeout_ms > 60000 ||
      row.cooldown_ms < 100 ||
      row.cooldown_ms > 60000 ||
      row.failures_before_open > 20 ||
      row.daily_request_limit > 10000 ||
      monthly < cost) return null;

  try {
    const configurationId = normalizeProviderId(row.id);

    const request = createProviderTransport({
      type: row.provider_type,
      baseUrl: row.api_base_url,
      apiKey,
      model: row.model_name,
    }, options);

    return {
      id: row.provider_type as ProviderId,
      configurationId,
      model: row.model_name,
      enabled: true,
      priority: row.priority,
      timeoutMs: row.timeout_ms,
      cooldownMs: row.cooldown_ms,
      failuresBeforeOpen: row.failures_before_open,
      dailyRequestLimit: row.daily_request_limit,
      dailyCostMicros: Math.min(daily, monthly),
      monthlyCostMicros: monthly,
      requestCostMicros: cost,
      request,
    };
  } catch {
    return null;
  }
}