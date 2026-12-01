import { ProviderFailure } from './gateway';
import { isAllowedProviderEndpoint } from './provider-security';

type TransportConfig = {
  type: string;
  baseUrl: string;
  apiKey: string;
  model: string;
};

export function createProviderTransport(
  config: TransportConfig,
  options: {
    enabled: () => boolean;
    fetcher?: typeof fetch;
  },
) {
  const supported = [
    'OPENAI', 'GEMINI', 'DEEPSEEK',
    'GROQ', 'OPENROUTER',
  ];

  if (!supported.includes(config.type) ||
      !isAllowedProviderEndpoint(config.type, config.baseUrl) ||
      !config.apiKey.trim() ||
      !config.model.trim()) {
    throw new Error('Invalid advisory transport configuration.');
  }

  const base = config.baseUrl.replace(/\/+$/, '');
  const fetcher = options.fetcher ?? fetch;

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

    const gemini = config.type === 'GEMINI';

    const url = gemini
      ? `${base}/models/${encodeURIComponent(model)}:generateContent`
      : `${base}/chat/completions`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (gemini) {
      headers['x-goog-api-key'] = config.apiKey;
    } else {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }

    const body = gemini
      ? {
          contents: [{ parts: [{ text: input }] }],
          generationConfig: { maxOutputTokens: 256 },
        }
      : {
          model,
          messages: [{ role: 'user', content: input }],
          max_tokens: 256,
          stream: false,
        };

    if (!options.enabled() || signal.aborted) {
      throw new ProviderFailure('PROVIDER');
    }

    let response: Response;

    try {
      response = await fetcher(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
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
      await response.body?.cancel().catch(() => {});

      if (response.status === 429) {
        const seconds = Number(
          response.headers.get('retry-after') ?? '0',
        );
        throw new ProviderFailure(
          'RATE_LIMIT',
          Number.isFinite(seconds)
            ? Math.min(3600000, Math.max(0, seconds * 1000))
            : 0,
        );
      }

      throw new ProviderFailure('PROVIDER');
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
    };

    try {
      result = JSON.parse(raw);
    } catch {
      throw new ProviderFailure('INVALID_OUTPUT');
    }

    const text = gemini
      ? result?.candidates?.[0]?.content?.parts?.[0]?.text
      : result?.choices?.[0]?.message?.content;

    if (!options.enabled() || signal.aborted) {
      throw new ProviderFailure('PROVIDER');
    }

    if (typeof text !== 'string' ||
        !text.trim() || text.length > 8192) {
      throw new ProviderFailure('INVALID_OUTPUT');
    }

    return text.trim();
  };
}