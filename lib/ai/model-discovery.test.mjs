import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverProviderModels } from './model-discovery.ts';

test('Ollama discovery returns free inference models from api/tags', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/api\/tags$/);
    return new Response(JSON.stringify({
      models: [{ name: 'llama3.2' }, { name: 'qwen2.5:7b' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const catalog = await discoverProviderModels({
      providerType: 'OLLAMA',
      apiBaseUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      apiVersion: '',
      timeoutMs: 1000,
      freeCompatible: true,
    });
    assert.equal(catalog.source, 'API');
    assert.deepEqual(catalog.models.map((model) => model.id), ['llama3.2', 'qwen2.5:7b']);
    assert.ok(catalog.models.every((model) => model.costStatus === 'FREE'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini discovery uses x-goog-api-key and preserves exact model IDs', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/models$/);
    assert.equal(init?.headers?.['x-goog-api-key'], 'test-secret');
    assert.equal(init?.headers?.Authorization, undefined);
    return new Response(JSON.stringify({
      models: [{
        name: 'models/gemini-2.5-flash',
        displayName: 'Gemini 2.5 Flash',
        inputTokenLimit: 1000000,
        outputTokenLimit: 8192,
        supportedGenerationMethods: ['generateContent'],
        version: '2.5',
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const catalog = await discoverProviderModels({
      providerType: 'GEMINI',
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'test-secret',
      apiVersion: '',
      timeoutMs: 1000,
      freeCompatible: false,
    });
    assert.equal(catalog.models[0]?.id, 'gemini-2.5-flash');
    assert.equal(catalog.models[0]?.contextLimit, 1000000);
    assert.equal(catalog.models[0]?.costStatus, 'UNKNOWN');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini discovery falls back from v1beta to v1 after HTTP 400', async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes('/v1beta/')) {
      return new Response(JSON.stringify({ error: { message: 'unsupported version' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const catalog = await discoverProviderModels({
      providerType: 'GEMINI',
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'test-secret',
      apiVersion: '',
      timeoutMs: 1000,
      freeCompatible: false,
    });
    assert.equal(catalog.source, 'API');
    assert.equal(catalog.models[0]?.id, 'gemini-2.5-flash');
    assert.ok(urls.some((url) => url.includes('/v1/models')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini discovery preserves authentication and quota failures without retrying another version', async () => {
  for (const [status, diagnosis] of [[401, 'AUTH_401'], [403, 'FORBIDDEN_403'], [429, 'RATE_LIMIT_429']]) {
    let requests = 0;
    const catalog = await discoverProviderModels({
      providerType: 'GEMINI',
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'test-key',
      apiVersion: '',
      timeoutMs: 1000,
      freeCompatible: false,
      fetcher: async () => {
        requests++;
        return new Response('{}', { status });
      },
    });
    assert.equal(requests, 1);
    assert.ok(catalog.manualReason?.includes(diagnosis));
  }
});

test('Anthropic uses official model listing and custom providers use manual fallback', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/models$/);
    assert.equal(init?.headers?.['x-api-key'], 'test-secret');
    assert.equal(init?.headers?.['anthropic-version'], '2023-06-01');
    return new Response(JSON.stringify({
      data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', type: 'model' }],
      has_more: false,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  let anthropic;
  try {
    anthropic = await discoverProviderModels({
      providerType: 'ANTHROPIC',
      apiBaseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'test-secret',
      apiVersion: '2023-06-01',
      timeoutMs: 1000,
      freeCompatible: false,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  const custom = await discoverProviderModels({
    providerType: 'CUSTOM',
    apiBaseUrl: 'https://example.com/v1',
    apiKey: 'test-secret',
    apiVersion: '',
    timeoutMs: 1000,
    freeCompatible: false,
  });
  assert.equal(anthropic.source, 'API');
  assert.equal(anthropic.models[0]?.id, 'claude-sonnet-4-5');
  assert.equal(custom.source, 'MANUAL');
});

test('NaraRouter uses the OpenAI-compatible catalog and blocks paid or unknown-cost models', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://router.bynara.id/v1/models');
    assert.equal(init?.headers?.Authorization, 'Bearer test-secret');
    assert.equal(init?.headers?.['x-api-key'], undefined);
    return new Response(JSON.stringify({
      object: 'list',
      data: [
        {
          id: 'zero-cost-chat',
          name: 'Zero Cost Chat',
          context_window: 32000,
          input_idr_per_1m: 0,
          output_idr_per_1m: 0,
        },
        {
          id: 'paid-chat',
          name: 'Paid Chat',
          input_idr_per_1m: 100,
          output_idr_per_1m: 200,
          payg_enabled: true,
        },
        { id: 'unpriced-chat', name: 'Unpriced Chat' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const catalog = await discoverProviderModels({
      providerType: 'NARAROUTER',
      apiBaseUrl: 'https://router.bynara.id/v1',
      apiKey: 'test-secret',
      apiVersion: '',
      timeoutMs: 1000,
      freeCompatible: true,
    });
    assert.equal(catalog.source, 'API');
    assert.deepEqual(catalog.models.map((model) => model.id), [
      'zero-cost-chat', 'unpriced-chat', 'paid-chat',
    ]);
    assert.deepEqual(catalog.models.map((model) => model.costStatus), [
      'FREE', 'UNKNOWN', 'PAID',
    ]);
    assert.equal(catalog.models[0]?.contextLimit, 32000);
    assert.equal(catalog.models[0]?.pricing?.currency, 'IDR');
    assert.deepEqual(catalog.models[2]?.billing, {
      paygEnabled: true,
      subscriptionCoverage: 'UNKNOWN',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini and Anthropic discovery paginate cleanly', async () => {
  const urls = [];
  const fetcher = async (url) => {
    const s = String(url);
    urls.push(s);
    if (s.includes('generativelanguage')) {
      if (s.includes('pageToken=p2')) {
        return new Response(JSON.stringify({
          models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] }],
        nextPageToken: 'p2',
      }), { status: 200 });
    }
    if (s.includes('after_id=m1')) {
      return new Response(JSON.stringify({
        data: [{ id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' }],
        has_more: false,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }],
      has_more: true,
      last_id: 'm1',
    }), { status: 200 });
  };

  const gem = await discoverProviderModels({
    providerType: 'GEMINI',
    apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'secret',
    apiVersion: '',
    timeoutMs: 1000,
    freeCompatible: false,
    fetcher,
  });
  const ant = await discoverProviderModels({
    providerType: 'ANTHROPIC',
    apiBaseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'secret',
    apiVersion: '2023-06-01',
    timeoutMs: 1000,
    freeCompatible: false,
    fetcher,
  });
  assert.deepEqual(gem.models.map(m => m.id).sort(), ['gemini-2.5-flash', 'gemini-2.5-pro']);
  assert.deepEqual(ant.models.map(m => m.id).sort(), ['claude-haiku-4-5', 'claude-sonnet-4-5']);
  assert.ok(urls.some(u => u.includes('pageToken=p2')));
  assert.ok(urls.some(u => u.includes('after_id=m1')));
});

test('OpenRouter distinguishes zero-cost free models from paid models and Custom supports fallback', async () => {
  const prevAllowed = process.env.SMARTEXIT_AI_ALLOWED_ORIGINS;
  process.env.SMARTEXIT_AI_ALLOWED_ORIGINS = 'https://custom.approved.example';
  try {
    const orCatalog = await discoverProviderModels({
      providerType: 'OPENROUTER',
      apiBaseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'secret',
      apiVersion: '',
      timeoutMs: 1000,
      freeCompatible: true,
      fetcher: async () => new Response(JSON.stringify({
        data: [
          { id: 'meta-llama/llama-3.3-70b:free', name: 'Llama Free', context_length: 131072, pricing: { prompt: '0', completion: '0' } },
          { id: 'openai/gpt-4.1-mini', name: 'GPT 4.1 Mini', context_length: 128000, pricing: { prompt: '0.0000004', completion: '0.0000016' } },
        ],
      }), { status: 200 }),
    });
    assert.deepEqual(orCatalog.models.map(m => [m.id, m.costStatus]), [
      ['meta-llama/llama-3.3-70b:free', 'FREE'],
      ['openai/gpt-4.1-mini', 'PAID'],
    ]);

    const customFallback = await discoverProviderModels({
      providerType: 'CUSTOM',
      apiBaseUrl: 'https://custom.approved.example/v1',
      apiKey: 'secret',
      apiVersion: '',
      timeoutMs: 1000,
      freeCompatible: false,
      fetcher: async () => new Response('Not Found', { status: 404 }),
    });
    assert.equal(customFallback.source, 'MANUAL');
    assert.match(customFallback.manualReason ?? '', /HTTP 404/);
  } finally {
    process.env.SMARTEXIT_AI_ALLOWED_ORIGINS = prevAllowed;
  }
});

test('Gemini HTTP 400 regional restriction does not retry v1 and reports regional restriction', async () => {
  let requests = 0;
  const catalog = await discoverProviderModels({
    providerType: 'GEMINI',
    apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'secret',
    apiVersion: '',
    timeoutMs: 1000,
    freeCompatible: false,
    fetcher: async () => {
      requests += 1;
      return new Response(JSON.stringify({
        error: { message: 'User location is not supported for the API use.' },
      }), { status: 400 });
    },
  });
  assert.equal(requests, 1);
  assert.equal(catalog.source, 'MANUAL');
  assert.match(catalog.manualReason ?? '', /REGIONAL_RESTRICTION:HTTP_400/);
});

test('OpenRouter does not mark :free models with missing or positive request pricing as FREE and warns when unverified', async () => {
  const catalog = await discoverProviderModels({
    providerType: 'OPENROUTER',
    apiBaseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'secret',
    apiVersion: '',
    timeoutMs: 1000,
    freeCompatible: false,
    fetcher: async () => new Response(JSON.stringify({
      data: [
        { id: 'vendor/model-true-zero:free', name: 'True Zero', pricing: { prompt: '0', completion: '0' } },
        { id: 'vendor/model-per-req:free', name: 'Per Req Fee', pricing: { prompt: '0', completion: '0', request: '0.002' } },
        { id: 'vendor/model-no-price:free', name: 'No Price' },
      ],
    }), { status: 200 }),
  });
  assert.equal(catalog.source, 'API');
  assert.match(catalog.warning ?? '', /owner-verified free eligibility/);
  const byId = new Map(catalog.models.map((m) => [m.id, m.costStatus]));
  assert.equal(byId.get('vendor/model-true-zero:free'), 'FREE');
  assert.equal(byId.get('vendor/model-per-req:free'), 'PAID');
  assert.equal(byId.get('vendor/model-no-price:free'), 'UNKNOWN');
});
