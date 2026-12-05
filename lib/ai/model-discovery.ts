import { fetchPinnedCustomEndpoint } from './custom-endpoint-fetch';
import { isAllowedProviderEndpoint } from './provider-security';

export type DiscoveredModel = {
  id: string;
  name: string;
  version: string | null;
  capabilities: string[];
  contextLimit: number | null;
  outputLimit: number | null;
  costStatus: 'FREE' | 'PAID' | 'UNKNOWN' | 'PREVIEW' | 'DEPRECATED';
  billing?: {
    paygEnabled: boolean | null;
    subscriptionCoverage: 'INCLUDED' | 'NOT_INCLUDED' | 'UNKNOWN';
  };
  pricing: Record<string, unknown> | null;
  deprecated: boolean;
  preview: boolean;
};

export type ModelCatalog = {
  providerType: string;
  models: DiscoveredModel[];
  discoveredAt: string;
  source: 'API' | 'MANUAL';
  manualReason: string | null;
  warning: string | null;
};

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function inferenceModel(model: { id: string; name?: string; deprecated?: boolean; preview?: boolean; contextLimit?: number | null; outputLimit?: number | null; capabilities?: string[]; pricing?: Record<string, unknown> | null }): DiscoveredModel {
  return {
    id: model.id,
    name: model.name || model.id,
    version: text(model.id)?.match(/(?:^|[-_:])(\\d{4}[-_]\\d{2}[-_]\\d{2}|v?\\d+(?:\\.\\d+)*)(?:[-_]|$)/)?.[1] ?? null,
    capabilities: model.capabilities?.length ? model.capabilities : ['text'],
    contextLimit: model.contextLimit ?? null,
    outputLimit: model.outputLimit ?? null,
    costStatus: model.deprecated
      ? 'DEPRECATED'
      : model.preview
        ? 'PREVIEW'
        : 'UNKNOWN',
    pricing: model.pricing ?? null,
    deprecated: Boolean(model.deprecated),
    preview: Boolean(model.preview),
  };
}

function openAiCompatible(payload: unknown, baseCostStatus: DiscoveredModel['costStatus'] = 'UNKNOWN'): DiscoveredModel[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const id = text((item as { id?: unknown }).id);
    if (!id) return [];
    const ownedBy = text((item as { owned_by?: unknown }).owned_by);
    const model = inferenceModel({
      id,
      name: text((item as { name?: unknown }).name) ?? id,
      capabilities: ['text', 'chat'],
      pricing: null,
    });
    model.costStatus = baseCostStatus;
    if (ownedBy) model.name = `${model.name}${ownedBy !== 'unknown' ? '' : ''}`;
    return [model];
  });
}

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return fetcher(url, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, 60000))),
  });
}

async function providerResponseError(response: Response): Promise<string> {
  try {
    const body = await response.clone().json() as {
      error?: { message?: unknown; status?: unknown; code?: unknown } | string;
    };
    const message = typeof body.error === 'string'
      ? body.error
      : typeof body.error?.message === 'string'
        ? body.error.message
        : null;
    if (message) {
      const sanitized = message
        .replace(/(?:api[_ -]?key|token|secret|bearer)[^\s,.;:]*/gi, '[credential]')
        .slice(0, 160);
      return `HTTP_${response.status}:${sanitized}`;
    }
  } catch {}
  return `HTTP_${response.status}`;
}

export async function discoverProviderModels(input: {
  providerType: string;
  apiBaseUrl: string;
  apiKey: string;
  apiVersion: string;
  timeoutMs: number;
  freeCompatible: boolean;
  fetcher?: typeof fetch;
}): Promise<ModelCatalog> {
  const base = input.apiBaseUrl.replace(/\/+$/, '');
  const discoveredAt = new Date().toISOString();
  const manual = (reason: string): ModelCatalog => ({
    providerType: input.providerType,
    models: [],
    discoveredAt,
    source: 'MANUAL',
    manualReason: reason,
    warning: null,
  });
  if (input.providerType === 'CUSTOM') {
    if (!input.apiKey.trim() || !isAllowedProviderEndpoint('CUSTOM', input.apiBaseUrl, process.env.SMARTEXIT_AI_ALLOWED_ORIGINS ?? '')) {
      return manual('Custom providers require manual model configuration unless an approved HTTPS compatible catalog endpoint is configured.');
    }
    try {
      const pinnedFetcher = input.fetcher ?? (fetchPinnedCustomEndpoint as unknown as typeof fetch);
      const response = await fetchJson(
        `${base}/models`,
        { Accept: 'application/json', Authorization: `Bearer ${input.apiKey}` },
        input.timeoutMs,
        pinnedFetcher,
      );
      if (!response.ok) {
        return manual(`Custom provider catalog endpoint returned HTTP ${response.status}; using manual model input.`);
      }
      const payload = await response.json() as unknown;
      const models = openAiCompatible(payload, input.freeCompatible ? 'FREE' : 'UNKNOWN');
      if (!models.length) {
        return manual('Custom provider catalog returned no models; using manual model input.');
      }
      return { providerType: input.providerType, models, discoveredAt, source: 'API', manualReason: null, warning: null };
    } catch (error) {
      return manual(`Custom provider model discovery unavailable (${catalogError(error)}); using manual model input.`);
    }
  }

  if (input.providerType === 'OLLAMA') {
    if (!isAllowedOllamaUrl(input.apiBaseUrl)) return manual('Ollama endpoint must be loopback and port 11434.');
    try {
      const response = await fetchJson(`${base}/api/tags`, {}, input.timeoutMs);
      if (!response.ok) throw new Error(`OLLAMA_${response.status}`);
      const payload = await response.json() as { models?: unknown };
      if (!payload || !Array.isArray(payload.models)) throw new Error('INVALID_RESPONSE');
      const models = payload.models.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const id = text((item as { name?: unknown }).name);
        if (!id) return [];
        const model = inferenceModel({ id, name: id, capabilities: ['text', 'chat'], preview: id.includes('-preview') });
        model.costStatus = 'FREE';
        return [model];
      });
      return { providerType: input.providerType, models, discoveredAt, source: 'API', manualReason: null, warning: null };
    } catch (error) {
      return { providerType: input.providerType, models: [], discoveredAt, source: 'MANUAL', manualReason: `Ollama discovery failed: ${catalogError(error)}`, warning: null };
    }
  }

  if (!input.apiKey.trim()) return manual('Saved API key is required for provider model discovery.');

  try {
    let url: string;
    const headers: Record<string, string> = { Accept: 'application/json' };
    let fallbackUrls: string[] = [];
    if (input.providerType === 'GEMINI') {
      const geminiBase = /\/v1(?:beta)?$/i.test(base) ? base : `${base}/v1beta`;
      url = `${geminiBase}/models`;
      headers['x-goog-api-key'] = input.apiKey;
      fallbackUrls = geminiBase.endsWith('/v1beta')
        ? [`${geminiBase.replace(/\/v1beta$/, '/v1')}/models`]
        : geminiBase.endsWith('/v1')
          ? [`${geminiBase.replace(/\/v1$/, '/v1beta')}/models`]
          : [];
    } else if (input.providerType === 'XAI' || input.providerType === 'OPENAI') {
      let apiBase = base;
      try {
        const parsed = new URL(base);
        if (parsed.pathname === '/' || parsed.pathname === '') {
          apiBase = `${base}/v1`;
        }
      } catch {
        // Keep base as provided
      }
      url = `${apiBase}/models`;
      headers.Authorization = `Bearer ${input.apiKey}`;
    } else if (input.providerType === 'ANTHROPIC') {
      url = `${base}/models`;
      headers['x-api-key'] = input.apiKey;
      headers['anthropic-version'] = input.apiVersion || '2023-06-01';
    } else {
      url = `${base}/models`;
      headers.Authorization = `Bearer ${input.apiKey}`;
    }

    let response = await fetchJson(url, headers, input.timeoutMs, input.fetcher);
    if (input.providerType === 'GEMINI' && [400, 404].includes(response.status)) {
      const initialError = await providerResponseError(response);
      if (response.status === 400 && /location|region|country|geograph|not supported for the api|unavailable in/i.test(initialError)) {
        throw new Error(`REGIONAL_RESTRICTION:${initialError}`);
      }
      if (response.status === 400 && /\[credential\]\s*(?:not valid|invalid)|api key not valid|invalid api key|api_key_invalid/i.test(initialError)) {
        throw new Error(`AUTH_400:${initialError}`);
      }
      for (const fallbackUrl of fallbackUrls) {
        if (fallbackUrl === url) continue;
        const fallback = await fetchJson(fallbackUrl, headers, input.timeoutMs, input.fetcher);
        response = fallback;
        if (fallback.ok) {
          url = fallbackUrl;
          break;
        }
        if (fallback.status === 429) {
          throw new Error('RATE_LIMIT_429');
        }
      }
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error('AUTH_401');
      if (response.status === 403) throw new Error('FORBIDDEN_403');
      if (response.status === 429) throw new Error('RATE_LIMIT_429');
      throw new Error(await providerResponseError(response));
    }
    const payload = await response.json() as unknown;
    let models: DiscoveredModel[];
    if (input.providerType === 'GEMINI') {
      const allItems: unknown[] = [];
      let currentPayload = payload as { models?: unknown; nextPageToken?: unknown };
      for (let page = 0; page < 5; page += 1) {
        if (!Array.isArray(currentPayload?.models)) {
          if (page === 0) throw new Error('INVALID_RESPONSE');
          break;
        }
        allItems.push(...currentPayload.models);
        const token = text(currentPayload.nextPageToken);
        if (!token) break;
        const nextUrl = new URL(url);
        nextUrl.searchParams.set('pageSize', '100');
        nextUrl.searchParams.set('pageToken', token);
        const nextResp = await fetchJson(nextUrl.toString(), headers, input.timeoutMs, input.fetcher);
        if (!nextResp.ok) break;
        currentPayload = await nextResp.json() as { models?: unknown; nextPageToken?: unknown };
      }
      const seen = new Set<string>();
      models = allItems.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const rawName = text((item as { name?: unknown }).name);
        const id = rawName?.replace(/^models\//, '') ?? null;
        if (!id || seen.has(id)) return [];
        seen.add(id);
        const methods = (item as { supportedGenerationMethods?: unknown }).supportedGenerationMethods;
        const capabilities = Array.isArray(methods) &&
          methods.includes('generateContent')
          ? ['text', 'chat']
          : ['text'];
        const model = inferenceModel({
          id,
          name: text((item as { displayName?: unknown }).displayName) ?? id,
          capabilities,
          contextLimit: integer((item as { inputTokenLimit?: unknown }).inputTokenLimit),
          outputLimit: integer((item as { outputTokenLimit?: unknown }).outputTokenLimit),
          preview: id.includes('preview') || /preview/i.test(text((item as { name?: unknown }).name) ?? ''),
          deprecated: Boolean((item as { deprecationReason?: unknown }).deprecationReason),
        });
        model.costStatus = model.deprecated
          ? 'DEPRECATED'
          : model.preview
            ? 'PREVIEW'
            : input.freeCompatible
              ? 'FREE'
              : 'UNKNOWN';
        return [model];
      });
    } else if (input.providerType === 'ANTHROPIC') {
      const allItems: unknown[] = [];
      let currentPayload = payload as { data?: unknown; has_more?: unknown; last_id?: unknown };
      for (let page = 0; page < 5; page += 1) {
        if (!Array.isArray(currentPayload?.data)) {
          if (page === 0) throw new Error('INVALID_RESPONSE');
          break;
        }
        allItems.push(...currentPayload.data);
        const lastId = text(currentPayload.last_id);
        if (currentPayload.has_more !== true || !lastId) break;
        const nextUrl = new URL(url);
        nextUrl.searchParams.set('limit', '100');
        nextUrl.searchParams.set('after_id', lastId);
        const nextResp = await fetchJson(nextUrl.toString(), headers, input.timeoutMs, input.fetcher);
        if (!nextResp.ok) break;
        currentPayload = await nextResp.json() as { data?: unknown; has_more?: unknown; last_id?: unknown };
      }
      const seen = new Set<string>();
      models = allItems.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        const id = text(record.id);
        if (!id || seen.has(id)) return [];
        seen.add(id);
        const model = inferenceModel({
          id,
          name: text(record.display_name) ?? text(record.name) ?? id,
          capabilities: ['text', 'chat'],
          contextLimit: integer(record.max_tokens),
        });
        model.costStatus = model.deprecated ? 'DEPRECATED' : model.preview ? 'PREVIEW' : 'UNKNOWN';
        return [model];
      });
    } else if (input.providerType === 'NARAROUTER') {
      const data = (payload as { data?: unknown }).data;
      if (!Array.isArray(data)) throw new Error('INVALID_RESPONSE');
      models = data.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const record = item as Record<string, unknown>;
        const id = text(record.id);
        if (!id) return [];
        const price = (perMillion: unknown, perThousand: unknown) => {
          if (typeof perMillion === 'number' && Number.isFinite(perMillion) && perMillion >= 0) {
            return { amount: perMillion, unit: 'per_1m_tokens' };
          }
          if (typeof perThousand === 'number' && Number.isFinite(perThousand) && perThousand >= 0) {
            return { amount: perThousand, unit: 'per_1k_tokens' };
          }
          return null;
        };
        const inputPricing = price(record.input_idr_per_1m, record.input_idr_per_1k);
        const outputPricing = price(record.output_idr_per_1m, record.output_idr_per_1k);
        const inputPrice = inputPricing?.amount;
        const outputPrice = outputPricing?.amount;
        const hasBothPrices = inputPricing !== null && outputPricing !== null;
        const hasPaidPrice = [inputPrice, outputPrice].some((value) => typeof value === 'number' && value > 0);
        const deprecated = Boolean(record.deprecated);
        const preview = Boolean(record.preview);
        const model = inferenceModel({
          id,
          name: text(record.name) ?? id,
          contextLimit: integer(record.context_window),
          capabilities: ['text', 'chat', ...(record.vision === true ? ['vision'] : [])],
          pricing: {
            ...(inputPricing ? { input: inputPricing.amount, inputUnit: inputPricing.unit } : {}),
            ...(outputPricing ? { output: outputPricing.amount, outputUnit: outputPricing.unit } : {}),
            currency: 'IDR',
          },
          deprecated,
          preview,
        });
        model.billing = {
          paygEnabled: typeof record.payg_enabled === 'boolean' ? record.payg_enabled : null,
          subscriptionCoverage: 'UNKNOWN',
        };
        model.costStatus = deprecated
          ? 'DEPRECATED'
          : preview
            ? 'PREVIEW'
            : hasPaidPrice
              ? 'PAID'
              : hasBothPrices && inputPrice === 0 && outputPrice === 0
                ? 'FREE'
                : 'UNKNOWN';
        return [model];
      });
    } else if (input.providerType === 'OPENROUTER') {
      const data = (payload as { data?: unknown }).data;
      if (!Array.isArray(data)) throw new Error('INVALID_RESPONSE');
      models = data.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const id = text((item as { id?: unknown }).id);
        if (!id) return [];
        const contextLimit = integer((item as { context_length?: unknown }).context_length);
        const pricingObj = (item as { pricing?: unknown }).pricing;
        const pricing = pricingObj && typeof pricingObj === 'object' ? pricingObj as Record<string, unknown> : null;
        const promptNum = pricing?.prompt !== undefined ? Number(pricing.prompt) : NaN;
        const completionNum = pricing?.completion !== undefined ? Number(pricing.completion) : NaN;
        const extraPrices = [pricing?.request, pricing?.image, pricing?.internal_reasoning]
          .map((value) => (value !== undefined && value !== null ? Number(value) : NaN));
        const hasPrices = Number.isFinite(promptNum) && Number.isFinite(completionNum);
        const hasPaidExtra = extraPrices.some((value) => Number.isFinite(value) && value > 0);
        const isZeroFree = hasPrices && promptNum === 0 && completionNum === 0 && !hasPaidExtra;
        const hasPaidPrice =
          hasPaidExtra ||
          (Number.isFinite(promptNum) && promptNum > 0) ||
          (Number.isFinite(completionNum) && completionNum > 0);
        const model = inferenceModel({ id, name: text((item as { name?: unknown }).name) ?? id, capabilities: ['text', 'chat'], contextLimit, pricing });
        model.costStatus = model.deprecated
          ? 'DEPRECATED'
          : model.preview
            ? 'PREVIEW'
            : hasPaidPrice
              ? 'PAID'
              : isZeroFree
                ? 'FREE'
                : 'UNKNOWN';
        return [model];
      });
    } else {
      models = openAiCompatible(payload, input.freeCompatible ? 'FREE' : 'UNKNOWN');
    }
    models.sort((a, b) => {
      const rank = (model: DiscoveredModel) => model.costStatus === 'FREE' ? 0 : model.costStatus === 'UNKNOWN' ? 1 : 2;
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });
    const warning =
      input.providerType === 'OPENROUTER' &&
      !input.freeCompatible &&
      models.some((m) => m.costStatus === 'FREE' || m.id.endsWith(':free'))
        ? 'Zero-cost catalog entries still require owner-verified free eligibility, $0 monthly cap, and server free-use authorization before dispatch.'
        : null;
    return { providerType: input.providerType, models, discoveredAt, source: 'API', manualReason: null, warning };
  } catch (error) {
    return {
      providerType: input.providerType,
      models: [],
      discoveredAt,
      source: 'MANUAL',
      manualReason: `Model discovery failed: ${catalogError(error)}.`,
      warning: null,
    };
  }
}

function catalogError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'REQUEST_TIMEOUT';
    return error.message;
  }
  return 'UNAVAILABLE';
}

function isAllowedOllamaUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' &&
      url.port === '11434' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1');
  } catch {
    return false;
  }
}
