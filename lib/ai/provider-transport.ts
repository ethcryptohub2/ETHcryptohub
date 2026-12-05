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

const QUOTA_ERROR_CODES = new Set([
  'insufficient_quota',
  'quota_exceeded',
  'billing_hard_limit_reached',
  'insufficient_credits',
]);

function parseDurationToMs(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n > 1e12) return Math.max(0, n - Date.now());
    if (n > 1e9) return Math.max(0, n * 1000 - Date.now());
    return n * 1000;
  }
  const tokenPattern = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/g;
  let totalMs = 0;
  let matched = false;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(trimmed)) !== null) {
    matched = true;
    const amount = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(amount)) continue;
    if (unit === 'ms') totalMs += amount;
    else if (unit === 's') totalMs += amount * 1000;
    else if (unit === 'm') totalMs += amount * 60_000;
    else if (unit === 'h') totalMs += amount * 3_600_000;
  }
  return matched ? totalMs : null;
}

function parseRateLimitRetryMs(headers: Headers): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter && retryAfter.trim()) {
    const seconds = Number(retryAfter);
    const delayMs = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delayMs) && delayMs > 0) {
      return Math.min(3_600_000, Math.max(0, Math.round(delayMs)));
    }
  }
  for (const headerName of ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'x-ratelimit-reset']) {
    const raw = headers.get(headerName);
    if (!raw) continue;
    const ms = parseDurationToMs(raw);
    if (ms !== null && Number.isFinite(ms) && ms > 0) {
      return Math.min(3_600_000, Math.max(0, Math.round(ms)));
    }
  }
  return 0;
}

function normalizeEndpointBase(providerType: string, base: string): string {
  if (providerType === 'GEMINI' && !/\/v1(?:beta)?$/i.test(base)) {
    return `${base}/v1beta`;
  }
  if (providerType === 'OPENAI' || providerType === 'XAI') {
    try {
      const parsed = new URL(base);
      if (parsed.pathname === '/' || parsed.pathname === '') {
        return `${base}/v1`;
      }
    } catch {
      // Keep original base when URL cannot be parsed
    }
  }
  return base;
}

async function readSanitizedErrorDetail(
  response: Response,
  failure: { insufficientQuota?: boolean; invalidApiKey?: boolean },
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
        error?: { message?: unknown; code?: unknown; type?: unknown; status?: unknown } | string;
        message?: unknown;
      };
      if (parsed.error && typeof parsed.error === 'object') {
        failure.insufficientQuota = [parsed.error.code, parsed.error.type].some(
          (value) => typeof value === 'string' && QUOTA_ERROR_CODES.has(value.toLowerCase()),
        );
      }
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : null;
      if (msg) {
        if (/api[_ -]?key.*(?:not valid|invalid|expired)|invalid[_ -]?api[_ -]?key|api_key_invalid/i.test(msg)) {
          failure.invalidApiKey = true;
        }
        return sanitizeErrorDetail(msg);
      }
    } catch {
      if (/api[_ -]?key.*(?:not valid|invalid|expired)|invalid[_ -]?api[_ -]?key|api_key_invalid/i.test(trimmed)) {
        failure.invalidApiKey = true;
      }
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

  const base = normalizeEndpointBase(config.type, config.baseUrl.replace(/\/+$/, ''));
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
      if (providerType === 'OPENROUTER') {
        headers['X-Title'] = 'SmartExit Advisory';
      }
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
      const failure: { insufficientQuota?: boolean; invalidApiKey?: boolean } = {};
      const detail = await readSanitizedErrorDetail(response, failure);

      if (response.status === 400) {
        const detailText = (detail ?? '').toLowerCase();
        if (/location|region|country|geograph|not supported for the api|unavailable in/.test(detailText)) {
          throw new ProviderFailure(
            'REGIONAL_RESTRICTION',
            6 * 60 * 60 * 1000,
            400,
            detail,
          );
        }
        if (failure.invalidApiKey || /api key not valid|invalid api key|api_key_invalid|expired.*api key/.test(detailText)) {
          throw new ProviderFailure(
            'AUTHENTICATION',
            15 * 60 * 1000,
            400,
            detail,
          );
        }
        if (/model.*not found|not supported for generatecontent|invalid model|unknown model/.test(detailText)) {
          throw new ProviderFailure(
            'MODEL_ACCESS',
            15 * 60 * 1000,
            400,
            detail,
          );
        }
      }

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
        if (/insufficient (credit|balance|funds)|credit balance|quota exceeded|billing/.test(detailText)) {
          throw new ProviderFailure(
            'CREDITS_EXHAUSTED',
            60 * 60 * 1000,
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
        if (/model|generatecontent|entity was not found|does not exist/.test(detailText)) {
          throw new ProviderFailure(
            'MODEL_ACCESS',
            15 * 60 * 1000,
            404,
            detail,
          );
        }
      }

      if (response.status === 429) {
        const retryMs = parseRateLimitRetryMs(response.headers);
        const detailText = (detail ?? '').toLowerCase();
        const looksLikeDailyQuota =
          /insufficient_quota|insufficient (credit|balance|funds)|quota exceeded|exceeded your current quota|billing|credit balance|payment required|free-models-per-day|requests per day|tokens per day|daily.*limit|\brpd\b|\btpd\b/.test(detailText);
        const looksLikePerMinuteLimit =
          /requests per min|tokens per min|per_?min(ute)?\b|\brpm\b|\btpm\b|free-models-per-min/.test(detailText);
        if (failure.insufficientQuota || (looksLikeDailyQuota && !looksLikePerMinuteLimit)) {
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
        content?: { parts?: Array<{ text?: unknown; thought?: unknown }> };
      }>;
      output?: Array<{
        content?: Array<{ type?: string; text?: unknown }>;
      }>;
      output_text?: unknown;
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

    const geminiParts = result?.candidates?.[0]?.content?.parts;
    const geminiText = Array.isArray(geminiParts)
      ? (geminiParts
          .filter((part) => part?.thought !== true && typeof part?.text === 'string' && part.text.trim())
          .map((part) => part.text as string)
          .join('') || geminiParts[0]?.text)
      : undefined;
    const responsesParts = result?.output
      ?.flatMap((item) => item.content ?? [])
      .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
      .map((part) => part.text as string) ?? [];
    const responsesText = responsesParts.length > 0
      ? responsesParts.join('')
      : typeof result?.output_text === 'string'
        ? result.output_text
        : undefined;

    const text = gemini
      ? geminiText
      : responsesApi
        ? responsesText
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
