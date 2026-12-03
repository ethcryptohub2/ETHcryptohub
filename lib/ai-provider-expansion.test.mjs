import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertCustomEndpointPublic,
  isAllowedProviderEndpoint,
} from './ai/provider-security.ts';
import { createProviderTransport } from './ai/provider-transport.ts';

test('xAI and Anthropic accept only their fixed HTTPS origins', () => {
  assert.equal(isAllowedProviderEndpoint(
    'XAI', 'https://api.x.ai/v1',
  ), true);
  assert.equal(isAllowedProviderEndpoint(
    'ANTHROPIC', 'https://api.anthropic.com/v1',
  ), true);
  assert.equal(isAllowedProviderEndpoint(
    'XAI', 'https://api.x.ai.attacker.example/v1',
  ), false);
  assert.equal(isAllowedProviderEndpoint(
    'ANTHROPIC', 'http://api.anthropic.com/v1',
  ), false);
});

test('NaraRouter accepts only its official HTTPS origin', () => {
  assert.equal(isAllowedProviderEndpoint(
    'NARAROUTER', 'https://router.bynara.id/v1',
  ), true);
  assert.equal(isAllowedProviderEndpoint(
    'NARAROUTER', 'https://router.bynara.id.attacker.example/v1',
  ), false);
  assert.equal(isAllowedProviderEndpoint(
    'NARAROUTER', 'http://router.bynara.id/v1',
  ), false);
});

test('Ollama is loopback-only and uses its documented default port', () => {
  assert.equal(isAllowedProviderEndpoint(
    'OLLAMA', 'http://localhost:11434',
  ), true);
  assert.equal(isAllowedProviderEndpoint(
    'OLLAMA', 'http://127.0.0.1:11434',
  ), true);
  assert.equal(isAllowedProviderEndpoint(
    'OLLAMA', 'http://0.0.0.0:11434',
  ), false);
  assert.equal(isAllowedProviderEndpoint(
    'OLLAMA', 'http://ollama.internal:11434',
  ), false);
  assert.equal(isAllowedProviderEndpoint(
    'OLLAMA', 'http://localhost:8080',
  ), false);
});

test('custom endpoints require an allowlisted public HTTPS origin', () => {
  assert.equal(isAllowedProviderEndpoint(
    'CUSTOM', 'https://custom.example/v1',
  ), false);
  assert.equal(isAllowedProviderEndpoint(
    'CUSTOM', 'https://custom.example/v1',
    'https://custom.example',
  ), true);
  assert.equal(isAllowedProviderEndpoint(
    'CUSTOM', 'https://127.0.0.1/v1',
    'https://127.0.0.1',
  ), false);
  assert.equal(isAllowedProviderEndpoint(
    'CUSTOM', 'https://custom.example/v1?token=secret',
    'https://custom.example',
  ), false);
});

test('custom DNS resolution rejects private and mixed public/private answers', async () => {
  await assert.rejects(
    assertCustomEndpointPublic('https://custom.example/v1', async () => [
      { address: '10.0.0.12' },
    ]),
    /public addresses/,
  );
  await assert.rejects(
    assertCustomEndpointPublic('https://custom.example/v1', async () => [
      { address: '203.0.113.8' },
    ]),
    /public addresses/,
  );
  await assert.doesNotReject(
    assertCustomEndpointPublic('https://custom.example/v1', async () => [
      { address: '8.8.8.8' },
    ]),
  );
});

test('Anthropic transport uses Messages headers, configured model and bounded tokens', async () => {
  let observed;
  const request = createProviderTransport({
    type: 'ANTHROPIC',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'test-secret',
    apiVersion: '2023-06-01',
    model: 'configured-model-id',
    maxOutputTokens: 77,
  }, {
    enabled: () => true,
    fetcher: async (url, init) => {
      observed = { url, init };
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: 'advisory only' }],
      }), { status: 200 });
    },
  });

  assert.equal(await request('sanitized fixture', 'configured-model-id', new AbortController().signal), 'advisory only');
  assert.equal(observed.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(observed.init.headers['x-api-key'], 'test-secret');
  assert.equal(observed.init.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(JSON.parse(observed.init.body), {
    model: 'configured-model-id',
    max_tokens: 77,
    messages: [{ role: 'user', content: 'sanitized fixture' }],
  });
});

test('xAI transport uses Responses and disables provider-side response storage', async () => {
  let observed;
  const request = createProviderTransport({
    type: 'XAI',
    baseUrl: 'https://api.x.ai/v1',
    apiKey: 'test-secret',
    model: 'current-model-config',
    maxOutputTokens: 48,
  }, {
    enabled: () => true,
    fetcher: async (url, init) => {
      observed = { url, init };
      return new Response(JSON.stringify({
        status: 'completed',
        output: [{
          content: [{ type: 'output_text', text: 'xAI advisory' }],
        }],
      }), { status: 200 });
    },
  });

  test('NaraRouter transport uses the official OpenAI-compatible chat endpoint', async () => {
    let observed;
    const request = createProviderTransport({
      type: 'NARAROUTER',
      baseUrl: 'https://router.bynara.id/v1',
      apiKey: 'test-secret',
      model: 'auto/bynara',
      maxOutputTokens: 32,
    }, {
      enabled: () => true,
      fetcher: async (url, init) => {
        observed = { url, init };
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'advisory fixture' } }],
          usage: { prompt_tokens: 4, completion_tokens: 3 },
        }), { status: 200 });
      },
    });

    assert.equal(
      await request('sanitized fixture', 'auto/bynara', new AbortController().signal),
      'advisory fixture',
    );
    assert.equal(observed.url, 'https://router.bynara.id/v1/chat/completions');
    assert.equal(observed.init.headers.Authorization, 'Bearer test-secret');
    assert.equal(observed.init.headers['x-api-key'], undefined);
    assert.deepEqual(JSON.parse(observed.init.body), {
      model: 'auto/bynara',
      messages: [{ role: 'user', content: 'sanitized fixture' }],
      max_tokens: 32,
      stream: false,
    });
  });

  assert.equal(await request('sanitized fixture', 'current-model-config', new AbortController().signal), 'xAI advisory');
  assert.equal(observed.url, 'https://api.x.ai/v1/responses');
  assert.deepEqual(JSON.parse(observed.init.body), {
    model: 'current-model-config',
    input: 'sanitized fixture',
    max_output_tokens: 48,
    store: false,
  });
});

test('Ollama transport is local, unauthenticated, and non-streaming', async () => {
  let observed;
  const request = createProviderTransport({
    type: 'OLLAMA',
    baseUrl: 'http://localhost:11434',
    apiKey: '',
    model: 'locally-configured-model',
    maxOutputTokens: 64,
  }, {
    enabled: () => true,
    fetcher: async (url, init) => {
      observed = { url, init };
      return new Response(JSON.stringify({
        message: { content: 'local advisory' },
      }), { status: 200 });
    },
  });

  assert.equal(await request('fixture', 'locally-configured-model', new AbortController().signal), 'local advisory');
  assert.equal(observed.url, 'http://localhost:11434/api/chat');
  assert.equal(observed.init.headers.Authorization, undefined);
  assert.equal(JSON.parse(observed.init.body).stream, false);
  assert.equal(JSON.parse(observed.init.body).options.num_predict, 64);
});

test('custom transport validates DNS before making an HTTP request', async () => {
  let fetched = false;
  const request = createProviderTransport({
    type: 'CUSTOM',
    baseUrl: 'https://custom.example/v1',
    allowedOrigins: 'https://custom.example',
    apiKey: 'test-secret',
    model: 'custom-model',
  }, {
    enabled: () => true,
    validateCustomEndpoint: async () => {
      throw new Error('private resolution rejected');
    },
    fetcher: async () => {
      fetched = true;
      return new Response('{}', { status: 200 });
    },
  });

  await assert.rejects(
    request('fixture', 'custom-model', new AbortController().signal),
    error => error.kind === 'PROVIDER',
  );
  assert.equal(fetched, false);
});
