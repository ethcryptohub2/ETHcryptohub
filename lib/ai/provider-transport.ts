import { ProviderFailure } from './gateway';
import {
  assertCustomEndpointPublic,
  isAllowedProviderEndpoint,
} from './provider-security';
import { fetchPinnedCustomEndpoint } from './custom-endpoint-fetch';

type TransportConfig = {
  type: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiVersion?: string;
  maxOutputTokens?: number;
  allowedOrigins?: string;
};

export type ProviderUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  reportedCostUsd: string | null;
};

function optionalInteger(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function optionalReportedCost(value: unknown, nanoUsd: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value.toFixed(8);
  }
  if (typeof nanoUsd === 'number' &&
      Number.isSafeInteger(nanoUsd) && nanoUsd >= 0) {
    return (nanoUsd / 1_000_000_000).toFixed(8);
  }
  return null;
}

function sanitizeErrorDetail(raw: string): string | undefined {
  const cleaned = raw
    .replace(/(?:api[_ -]?key|token|secret|bearer|authorization)[^\s,.;:"]*/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return cleaned || undefined;
}

async function readSanitizedErrorDetail(
  response: Response,
  failure: { insufficientQuota?: boolean },
): Promise<string | undefined> {
  try {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const decoder = new TextDecoder();
    let raw = '';
    let bytes = 0;
    try {
      while (bytes < 4096) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        raw += decoder.decode(chunk.value, { stream: true });
      }
      raw += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: unknown; code?: unknown; type?: unknown } | string;
        message?: unknown;
      };
      if (parsed.error && typeof parsed.error === 'object') {
        failure.insufficientQuota = [parsed.error.code, parsed.error.type].includes('insufficient_quota');
      }
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : null;
      if (msg) return sanitizeErrorDetail(msg);
    } catch {
      return sanitizeErrorDetail(trimmed);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function createProviderTransport(
  config: TransportConfig,
  options: {
    enabled: () => boolean;
    fetcher?: typeof fetch;
    validateCustomEndpoint?: (url: string) => Promise<void>;
    onUsage?: (usage: ProviderUsage) => void;
  },
) {
  const supported = [
    'OPENAI', 'GEMINI', 'DEEPSEEK',
    'GROQ', 'OPENROUTER', 'NARAROUTER', 'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM',
  ];
  const usesApiKey = config.type !== 'OLLAMA';
  const maxOutputTokens = config.maxOutputTokens ?? 256;

  if (!supported.includes(config.type) ||
      !isAllowedProviderEndpoint(
        config.type, config.baseUrl, config.allowedOrigins,
      ) ||
      (usesApiKey && !config.apiKey.trim()) ||
      !config.model.trim() ||
      !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < 1 ||
      maxOutputTokens > 8192) {
    throw new Error('Invalid advisory transport configuration.');
  }

  const base = config.baseUrl.replace(/\/+$/, '');
  const fetcher = options.fetcher ?? fetch;
  const providerType = config.type;

  return async function request(
    input: string,
    model: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (!options.enabled() || signal.aborted ||
        model !== config.model ||
        !input.trim() || input.length > 16000) {
      throw new ProviderFailure('PROVIDER');
    }

    const gemini = providerType === 'GEMINI';
    const anthropic = providerType === 'ANTHROPIC';
    const ollama = providerType === 'OLLAMA';
    const responsesApi = providerType === 'OPENAI' || providerType === 'XAI';

    const normalizedGeminiModel = model.replace(/^models\//i, '');
    const url = gemini
      ? `${base}/models/${encodeURIComponent(normalizedGeminiModel)}:generateContent`
      : responsesApi
        ? `${base}/responses`
      : anthropic
        ? `${base}/messages`
        : ollama
          ? `${base}/api/chat`
          : `${base}/chat/completions`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (gemini) {
      headers['x-goog-api-key'] = config.apiKey;
    } else if (anthropic) {
      headers['x-api-key'] = config.apiKey;
      headers['anthropic-version'] = config.apiVersion || '2023-06-01';
    } else if (!ollama) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }

    const body = gemini
      ? {
          contents: [{ parts: [{ text: input }] }],
          generationConfig: { maxOutputTokens },
        }
      : responsesApi
        ? {
            model,
            input,
            max_output_tokens: maxOutputTokens,
            store: false,
          }
      : anthropic
        ? {
            model,
            max_tokens: maxOutputTokens,
            messages: [{ role: 'user', content: input }],
          }
        : ollama
          ? {
              model,
              messages: [{ role: 'user', content: input }],
              stream: false,
              options: { num_predict: maxOutputTokens },
            }
      : {
          model,
          messages: [{ role: 'user', content: input }],
          max_tokens: maxOutputTokens,
          stream: false,
        };

    if (!options.enabled() || signal.aborted) {
      throw new ProviderFailure('PROVIDER');
    }

    let response: Response;

    if (providerType === 'CUSTOM') {
      try {
        if (options.validateCustomEndpoint) {
          await options.validateCustomEndpoint(config.baseUrl);
        } else if (options.fetcher) {
          await assertCustomEndpointPublic(config.baseUrl);
        }
      } catch {
        throw new ProviderFailure('PROVIDER');
      }
    }

    try {
      const requestInit: RequestInit = {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      };
      response = providerType === 'CUSTOM' && !options.fetcher
        ? await fetchPinnedCustomEndpoint(url, requestInit)
        : await fetcher(url, requestInit);
    } catch {
      throw new ProviderFailure(
        signal.aborted ? 'TIMEOUT' : 'NETWORK',
      );
    }

    if (!options.enabled() || signal.aborted) {
      await response.body?.cancel().catch(() => {});
      throw new ProviderFailure('PROVIDER');
    }

    if (!response.ok) {
      const failure: { insufficientQuota?: boolean } = {};
      const detail = await readSanitizedErrorDetail(response, failure);

      if (response.status === 402) {
        throw new ProviderFailure(
          'CREDITS_EXHAUSTED',
          60 * 60 * 1000,
          402,
          detail,
        );
      }

      if (response.status === 401) {
        throw new ProviderFailure(
          'AUTHENTICATION',
          15 * 60 * 1000,
          401,
          detail,
        );
      }

      if (response.status === 403) {
        const detailText = (detail ?? '').toLowerCase();
        if (/location|region|country|geograph|not supported|unavailable in/.test(detailText)) {
          throw new ProviderFailure(
            'REGIONAL_RESTRICTION',
            6 * 60 * 60 * 1000,
            403,
            detail,
          );
        }
        if (/model|permission|access|entitlement/.test(detailText)) {
          throw new ProviderFailure(
            'MODEL_ACCESS',
            15 * 60 * 1000,
            403,
            detail,
          );
        }
        throw new ProviderFailure(
          'ACCESS_DENIED',
          15 * 60 * 1000,
          403,
          detail,
        );
      }

      if (response.status === 404) {
        const detailText = (detail ?? '').toLowerCase();
        if (/model/.test(detailText)) {
          throw new ProviderFailure(
            'MODEL_ACCESS',
            15 * 60 * 1000,
            404,
            detail,
          );
        }
      }

      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after') ?? '0';
        const seconds = Number(retryAfter);
        const delayMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
        const retryMs = Number.isFinite(delayMs) ? Math.min(3600000, Math.max(0, delayMs)) : 0;
        const detailText = (detail ?? '').toLowerCase();
        const looksLikeRateLimit =
          /rate.?limit|too many requests|requests per|tokens per|per_?min(ute)?\b|\brpm\b/.test(detailText);
        const looksLikeQuota =
          /insufficient_quota|insufficient (credit|balance|funds)|quota exceeded|exceeded your current quota|billing|credit balance|payment required/.test(detailText);
        if (failure.insufficientQuota || (!looksLikeRateLimit && looksLikeQuota)) {
          throw new ProviderFailure(
            'QUOTA_EXCEEDED',
            Math.max(retryMs, 60 * 60 * 1000),
            429,
            detail,
          );
        }
        throw new ProviderFailure(
          'RATE_LIMIT',
          retryMs,
          429,
          detail,
        );
      }

      throw new ProviderFailure('PROVIDER', 0, response.status, detail);
    }

    const reader = response.body?.getReader();

    if (!reader) {
      throw new ProviderFailure('INVALID_OUTPUT');
    }

    const decoder = new TextDecoder();
    let raw = '';
    let bytes = 0;

    try {
      while (true) {
        if (!options.enabled() || signal.aborted) {
          throw new ProviderFailure('PROVIDER');
        }

        const chunk = await reader.read();

        if (chunk.done) break;

        bytes += chunk.value.byteLength;

        if (bytes > 131072) {
          throw new ProviderFailure('INVALID_OUTPUT');
        }

        raw += decoder.decode(chunk.value, { stream: true });
      }

      raw += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    let result: {
      choices?: Array<{ message?: { content?: unknown } }>;
      candidates?: Array<{
        content?: { parts?: Array<{ text?: unknown }> };
      }>;
      output?: Array<{
        content?: Array<{ type?: string; text?: unknown }>;
      }>;
      content?: Array<{ type?: string; text?: unknown }>;
      message?: { content?: unknown };
      usage?: {
        prompt_tokens?: unknown;
        completion_tokens?: unknown;
        input_tokens?: unknown;
        output_tokens?: unknown;
        cost?: unknown;
        cost_in_nano_usd?: unknown;
        context_details?: {
          input_tokens?: unknown;
          output_tokens?: unknown;
        };
      };
      usageMetadata?: {
        promptTokenCount?: unknown;
        candidatesTokenCount?: unknown;
      };
      prompt_eval_count?: unknown;
      eval_count?: unknown;
    };

    try {
      result = JSON.parse(raw);
    } catch {
      throw new ProviderFailure('INVALID_OUTPUT');
    }

    const text = gemini
      ? result?.candidates?.[0]?.content?.parts?.[0]?.text
      : responsesApi
        ? result?.output
            ?.flatMap(item => item.content ?? [])
            .find(part => part.type === 'output_text')?.text
      : anthropic
        ? result?.content?.find(part => part.type === 'text')?.text
        : ollama
          ? result?.message?.content
          : result?.choices?.[0]?.message?.content;

    if (!options.enabled() || signal.aborted) {
      throw new ProviderFailure('PROVIDER');
    }

    if (typeof text !== 'string' ||
        !text.trim() || text.length > 8192) {
      throw new ProviderFailure('INVALID_OUTPUT');
    }

    const usage = result.usage;
    const geminiUsage = result.usageMetadata;
    options.onUsage?.({
      inputTokens: optionalInteger(
        usage?.input_tokens ??
        usage?.context_details?.input_tokens ??
        usage?.prompt_tokens ??
        geminiUsage?.promptTokenCount ??
        result.prompt_eval_count,
      ),
      outputTokens: optionalInteger(
        usage?.output_tokens ??
        usage?.context_details?.output_tokens ??
        usage?.completion_tokens ??
        geminiUsage?.candidatesTokenCount ??
        result.eval_count,
      ),
      reportedCostUsd: optionalReportedCost(
        usage?.cost,
        usage?.cost_in_nano_usd,
      ),
    });

    return text.trim();
  };
}
