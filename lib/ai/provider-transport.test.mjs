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
