import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderFailure } from './gateway.ts';
import { createProviderTransport } from './provider-transport.ts';

async function failureFor(status, headers = {}) {
  const request = createProviderTransport({
    type: 'OPENAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key',
    model: 'gpt-test',
    maxOutputTokens: 16,
  }, {
    enabled: () => true,
    fetcher: async () => new Response('{}', { status, headers }),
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
