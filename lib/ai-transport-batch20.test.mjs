import test from 'node:test';
import assert from 'node:assert/strict';
import { createProviderTransport } from './ai/provider-transport.ts';

const config = {
  type: 'OPENAI',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'fixture-only',
  model: 'fixture-model',
};

const signal = () => new AbortController().signal;

const success = () => Response.json({
  choices: [{ message: { content: 'Advisory only' } }],
});

test('approved providers use correct origins and bounded requests', async () => {
  const origins = {
    GROQ: 'https://api.groq.com/openai/v1',
    DEEPSEEK: 'https://api.deepseek.com',
    OPENROUTER: 'https://openrouter.ai/api/v1',
  };

  for (const [type, baseUrl] of Object.entries(origins)) {
    const request = createProviderTransport(
      { ...config, type, baseUrl },
      {
        enabled: () => true,
        fetcher: async (url, init) => {
          assert.equal(url, `${baseUrl}/chat/completions`);
          assert.equal(init.redirect, 'error');
          assert.equal(JSON.parse(init.body).max_tokens, 256);
          return success();
        },
      },
    );

    assert.equal(
      await request('TEST', config.model, signal()),
      'Advisory only',
    );
  }
});

test('OpenAI uses Responses with storage disabled', async () => {
  const request = createProviderTransport(config, {
    enabled: () => true,
    fetcher: async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(init.headers.Authorization, 'Bearer fixture-only');
      assert.deepEqual(JSON.parse(init.body), {
        model: 'fixture-model',
        input: 'TEST',
        max_output_tokens: 256,
        store: false,
      });
      return Response.json({
        output: [{
          content: [{ type: 'output_text', text: 'Advisory only' }],
        }],
      });
    },
  });

  assert.equal(await request('TEST', config.model, signal()), 'Advisory only');
});

test('Gemini uses its own response format', async () => {
  const request = createProviderTransport(
    {
      ...config,
      type: 'GEMINI',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    },
    {
      enabled: () => true,
      fetcher: async (url, init) => {
        assert.match(url, /:generateContent$/);
        assert.equal(init.headers['x-goog-api-key'], 'fixture-only');
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'OK' }] } }],
        });
      },
    },
  );

  assert.equal(await request('TEST', config.model, signal()), 'OK');
});

test('disabled transport performs zero network requests', async () => {
  let calls = 0;

  const request = createProviderTransport(config, {
    enabled: () => false,
    fetcher: async () => { calls++; return success(); },
  });

  await assert.rejects(request('TEST', config.model, signal()));
  assert.equal(calls, 0);
});

test('unapproved origin and custom transports are rejected', () => {
  assert.throws(() => createProviderTransport({
    ...config, baseUrl: 'https://example.com/v1',
  }, { enabled: () => true }));

  assert.throws(() => createProviderTransport({
    ...config, type: 'CUSTOM',
  }, { enabled: () => true }));
});

test('rate limit exposes bounded retry delay', async () => {
  const request = createProviderTransport(config, {
    enabled: () => true,
    fetcher: async () => new Response('', {
      status: 429,
      headers: { 'retry-after': '30' },
    }),
  });

  await assert.rejects(
    request('TEST', config.model, signal()),
    error => error.kind === 'RATE_LIMIT' &&
      error.retryAfterMs === 30000,
  );
});

test('invalid model output fails closed', async () => {
  const request = createProviderTransport(config, {
    enabled: () => true,
    fetcher: async () => Response.json({ unexpected: true }),
  });

  await assert.rejects(
    request('TEST', config.model, signal()),
    error => error.kind === 'INVALID_OUTPUT',
  );
});

test('oversized response is rejected', async () => {
  const request = createProviderTransport(config, {
    enabled: () => true,
    fetcher: async () => new Response('x'.repeat(140000)),
  });

  await assert.rejects(
    request('TEST', config.model, signal()),
    error => error.kind === 'INVALID_OUTPUT',
  );
});

test('revoked permission discards provider response', async () => {
  let enabled = true;

  const request = createProviderTransport(config, {
    enabled: () => enabled,
    fetcher: async () => {
      enabled = false;
      return success();
    },
  });

  await assert.rejects(request('TEST', config.model, signal()));
});

test('model substitution is rejected before dispatch', async () => {
  let calls = 0;

  const request = createProviderTransport(config, {
    enabled: () => true,
    fetcher: async () => { calls++; return success(); },
  });

  await assert.rejects(request('TEST', 'other-model', signal()));
  assert.equal(calls, 0);
});