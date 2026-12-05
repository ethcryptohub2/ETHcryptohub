import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderFailure } from './gateway.ts';
import { createProviderTransport } from './provider-transport.ts';

async function failureFor(status, headers = {}, body = '{}') {
  const request = createProviderTransport({
    type: 'OPENAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key',
    model: 'gpt-test',
    maxOutputTokens: 16,
  }, {
    enabled: () => true,
    fetcher: async () => new Response(body, { status, headers }),
  });

  try {
    await request('test prompt', 'gpt-test', new AbortController().signal);
    assert.fail(`Expected HTTP ${status} to fail.`);
  } catch (error) {
    assert.ok(error instanceof ProviderFailure);
    return error;
  }
}

test('provider transport classifies exhausted credits and access errors', async () => {
  const credits = await failureFor(402);
  assert.equal(credits.kind, 'CREDITS_EXHAUSTED');
  assert.equal(credits.httpStatus, 402);
  assert.equal(credits.retryAfterMs, 60 * 60 * 1000);

  const auth = await failureFor(401);
  assert.equal(auth.kind, 'AUTHENTICATION');
  assert.equal(auth.httpStatus, 401);

  const denied = await failureFor(403);
  assert.equal(denied.kind, 'ACCESS_DENIED');
  assert.equal(denied.httpStatus, 403);
});

test('provider transport preserves Retry-After for rate limits', async () => {
  const rateLimit = await failureFor(429, { 'Retry-After': '30' });
  assert.equal(rateLimit.kind, 'RATE_LIMIT');
  assert.equal(rateLimit.httpStatus, 429);
  assert.equal(rateLimit.retryAfterMs, 30000);
});

test('provider transport classifies regional, model-access and quota failures', async () => {
  const regional = await failureFor(403, {}, JSON.stringify({
    error: { message: 'User location is not supported for the API use.' },
  }));
  assert.equal(regional.kind, 'REGIONAL_RESTRICTION');
  assert.equal(regional.httpStatus, 403);
  assert.equal(regional.retryAfterMs, 6 * 60 * 60 * 1000);

  const modelDenied = await failureFor(403, {}, JSON.stringify({
    error: { message: 'You do not have access to model gpt-test.' },
  }));
  assert.equal(modelDenied.kind, 'MODEL_ACCESS');
  assert.equal(modelDenied.httpStatus, 403);

  const quota = await failureFor(429, {}, JSON.stringify({
    error: { message: 'You exceeded your current quota, please check your plan and billing details.' },
  }));
  assert.equal(quota.kind, 'QUOTA_EXCEEDED');
  assert.equal(quota.httpStatus, 429);
  assert.ok(quota.retryAfterMs >= 60 * 60 * 1000);

  const modelMissing = await failureFor(404, {}, JSON.stringify({
    error: { message: 'The model `gpt-test` does not exist.' },
  }));
  assert.equal(modelMissing.kind, 'MODEL_ACCESS');
  assert.equal(modelMissing.httpStatus, 404);

  const plainRateLimit = await failureFor(429, {}, JSON.stringify({
    error: { message: 'Rate limit reached for requests per minute.' },
  }));
  assert.equal(plainRateLimit.kind, 'RATE_LIMIT');
});

test('structured quota exhaustion takes precedence over generic rate-limit text', async () => {
  const quota = await failureFor(429, {}, JSON.stringify({
    error: { code: 'insufficient_quota', message: 'Too many requests.' },
  }));
  assert.equal(quota.kind, 'QUOTA_EXCEEDED');
});

test('provider transport honors a future HTTP-date Retry-After', async () => {
  const retryAt = new Date(Date.now() + 120_000).toUTCString();
  const rateLimit = await failureFor(429, { 'Retry-After': retryAt });
  assert.equal(rateLimit.kind, 'RATE_LIMIT');
  assert.ok(rateLimit.retryAfterMs > 60_000 && rateLimit.retryAfterMs <= 120_000);
});

test('Gemini classifies 400 regional/auth errors, 404 model errors, normalizes URLs, and skips thought parts', async () => {
  const gemFailure = async (status, body) => {
    const request = createProviderTransport({
      type: 'GEMINI',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'gem-key',
      model: 'models/gemini-2.5-flash-lite',
      maxOutputTokens: 64,
    }, {
      enabled: () => true,
      fetcher: async (url) => {
        assert.equal(
          String(url),
          'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent',
        );
        return new Response(JSON.stringify(body), { status });
      },
    });
    try {
      await request('ping', 'models/gemini-2.5-flash-lite', new AbortController().signal);
      assert.fail('Expected failure');
    } catch (err) {
      assert.ok(err instanceof ProviderFailure);
      return err;
    }
  };

  const reg = await gemFailure(400, { error: { message: 'User location is not supported for the API use.' } });
  assert.equal(reg.kind, 'REGIONAL_RESTRICTION');
  assert.equal(reg.httpStatus, 400);
  assert.equal(reg.retryAfterMs, 6 * 60 * 60 * 1000);

  const auth = await gemFailure(400, { error: { message: 'API key not valid. Please pass a valid API key.' } });
  assert.equal(auth.kind, 'AUTHENTICATION');
  assert.equal(auth.httpStatus, 400);

  const notFound = await gemFailure(404, { error: { message: 'Requested entity was not found.' } });
  assert.equal(notFound.kind, 'MODEL_ACCESS');
  assert.equal(notFound.httpStatus, 404);

  const thinkingReq = createProviderTransport({
    type: 'GEMINI',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'gem-key',
    model: 'gemini-2.5-flash',
    maxOutputTokens: 128,
  }, {
    enabled: () => true,
    fetcher: async () => Response.json({
      candidates: [{
        content: {
          parts: [
            { thought: true, text: 'internal reasoning' },
            { text: 'Gemini advisory OK' },
          ],
        },
      }],
    }),
  });
  assert.equal(await thinkingReq('ping', 'gemini-2.5-flash', new AbortController().signal), 'Gemini advisory OK');
});

test('OpenRouter headers, daily vs per-min 429 classification, Groq reset headers, and NaraRouter 403 credits', async () => {
  let seenHeaders;
  const openRouterRpm = createProviderTransport({
    type: 'OPENROUTER',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'or-key',
    model: 'google/gemma-4-31b-it:free',
  }, {
    enabled: () => true,
    fetcher: async (_url, init) => {
      seenHeaders = init.headers;
      return new Response(JSON.stringify({
        error: { message: 'Rate limit exceeded: free-models-per-min.' },
      }), {
        status: 429,
        headers: { 'x-ratelimit-reset': String(Date.now() + 45_000) },
      });
    },
  });
  await assert.rejects(
    openRouterRpm('ping', 'google/gemma-4-31b-it:free', new AbortController().signal),
    (err) => err instanceof ProviderFailure &&
      err.kind === 'RATE_LIMIT' &&
      err.retryAfterMs >= 30_000 &&
      err.retryAfterMs <= 45_000,
  );
  assert.equal(seenHeaders['X-Title'], 'SmartExit Advisory');

  const openRouterRpd = createProviderTransport({
    type: 'OPENROUTER',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'or-key',
    model: 'google/gemma-4-31b-it:free',
  }, {
    enabled: () => true,
    fetcher: async () => new Response(JSON.stringify({
      error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock.' },
    }), { status: 429 }),
  });
  await assert.rejects(
    openRouterRpd('ping', 'google/gemma-4-31b-it:free', new AbortController().signal),
    (err) => err instanceof ProviderFailure && err.kind === 'QUOTA_EXCEEDED' && err.retryAfterMs >= 60 * 60 * 1000,
  );

  const groqReset = createProviderTransport({
    type: 'GROQ',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: 'gsk-key',
    model: 'qwen/qwen3.8-27b',
  }, {
    enabled: () => true,
    fetcher: async () => new Response(JSON.stringify({
      error: { message: 'Rate limit reached on requests per minute (RPM).' },
    }), { status: 429, headers: { 'x-ratelimit-reset-requests': '2m30s' } }),
  });
  await assert.rejects(
    groqReset('ping', 'qwen/qwen3.8-27b', new AbortController().signal),
    (err) => err instanceof ProviderFailure && err.kind === 'RATE_LIMIT' && err.retryAfterMs === 150_000,
  );

  const naraCredits = createProviderTransport({
    type: 'NARAROUTER',
    baseUrl: 'https://router.bynara.id/v1',
    apiKey: 'nara-key',
    model: 'deepseek-v4-flash',
  }, {
    enabled: () => true,
    fetcher: async () => new Response(JSON.stringify({
      error: { message: 'Insufficient credit balance for this account.' },
    }), { status: 403 }),
  });
  await assert.rejects(
    naraCredits('ping', 'deepseek-v4-flash', new AbortController().signal),
    (err) => err instanceof ProviderFailure && err.kind === 'CREDITS_EXHAUSTED' && err.httpStatus === 403,
  );
});
