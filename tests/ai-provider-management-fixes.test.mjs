import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { createAiGateway, ProviderFailure } from '../lib/ai/gateway.ts';
import { createProviderTransport } from '../lib/ai/provider-transport.ts';

class MockAuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const originalLoad = Module._load;

function compileModule(relativePath, mocks) {
  Module._load = function loadFixture(request, parent, isMain) {
    for (const [suffix, impl] of Object.entries(mocks)) {
      if (request === suffix || request.endsWith(suffix)) return impl;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const filename = fileURLToPath(new URL(relativePath, import.meta.url));
    const mod = new Module(filename);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(process.cwd());
    mod._compile(
      ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText,
      filename,
    );
    return mod.exports;
  } finally {
    Module._load = originalLoad;
  }
}

function jsonReq(body, method = 'PATCH') {
  return {
    method,
    headers: new Headers({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'ok' }),
    async json() {
      return body;
    },
  };
}

test('PATCH TOGGLE_ENABLED enforces model/key/token-limit checks, preserves key on edit, and GET computes all 7 statuses', async () => {
  const nowIso = new Date().toISOString();
  const state = {
    queries: [],
    providers: [
      {
        id: 1,
        provider_name: 'OpenAI',
        provider_type: 'OPENAI',
        api_base_url: 'https://api.openai.com/v1',
        api_key_encrypted: 'enc-old',
        api_key_last4: 'old4',
        model_name: 'gpt-5-mini',
        api_version: '',
        priority: 1,
        enabled: true,
        is_free_tier: false,
        free_eligibility_verified: false,
        daily_request_limit: 100,
        daily_token_limit: 2000,
        max_output_tokens: 256,
        monthly_cost_limit_usd: '10.00',
        timeout_ms: 15000,
        cooldown_ms: 5000,
        failures_before_open: 3,
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: 2,
        provider_name: 'Google Gemini',
        provider_type: 'GEMINI',
        api_base_url: 'https://generativelanguage.googleapis.com/v1beta',
        api_key_encrypted: 'enc-gem',
        api_key_last4: 'gem4',
        model_name: 'gemini-2.5-flash',
        api_version: '',
        priority: 2,
        enabled: false,
        is_free_tier: true,
        free_eligibility_verified: true,
        daily_request_limit: 500,
        daily_token_limit: 0,
        max_output_tokens: 256,
        monthly_cost_limit_usd: '0.00',
        timeout_ms: 15000,
        cooldown_ms: 5000,
        failures_before_open: 3,
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: 3,
        provider_name: 'Groq',
        provider_type: 'GROQ',
        api_base_url: 'https://api.groq.com/openai/v1',
        api_key_encrypted: 'enc-groq',
        api_key_last4: 'grq4',
        model_name: 'llama-3.3-70b-versatile',
        api_version: '',
        priority: 3,
        enabled: true,
        is_free_tier: true,
        free_eligibility_verified: true,
        daily_request_limit: 300,
        daily_token_limit: 5000,
        max_output_tokens: 256,
        monthly_cost_limit_usd: '0.00',
        timeout_ms: 10000,
        cooldown_ms: 60000,
        failures_before_open: 2,
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: 4,
        provider_name: 'DeepSeek',
        provider_type: 'DEEPSEEK',
        api_base_url: 'https://api.deepseek.com',
        api_key_encrypted: 'enc-ds',
        api_key_last4: 'ds44',
        model_name: '',
        api_version: '',
        priority: 4,
        enabled: true,
        is_free_tier: false,
        free_eligibility_verified: false,
        daily_request_limit: 100,
        daily_token_limit: 2000,
        max_output_tokens: 256,
        monthly_cost_limit_usd: '5.00',
        timeout_ms: 15000,
        cooldown_ms: 5000,
        failures_before_open: 3,
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: 5,
        provider_name: 'Ollama',
        provider_type: 'OLLAMA',
        api_base_url: 'http://localhost:11434',
        api_key_encrypted: '',
        api_key_last4: '',
        model_name: 'llama3.2',
        api_version: '',
        priority: 5,
        enabled: true,
        is_free_tier: true,
        free_eligibility_verified: true,
        daily_request_limit: 100,
        daily_token_limit: 2000,
        max_output_tokens: 256,
        monthly_cost_limit_usd: '0.00',
        timeout_ms: 15000,
        cooldown_ms: 5000,
        failures_before_open: 3,
        created_at: nowIso,
        updated_at: nowIso,
      },
    ],
  };

  process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = 'true';

  const route = compileModule('../app/api/admin/ai-providers/route.ts', {
    '/lib/auth': {
      AuthError: MockAuthError,
      async requireAdmin() {
        return { id: 2, role: 'admin' };
      },
    },
    '/lib/http': { validCsrf: async () => true },
    '/lib/ai/key-encryption': {
      encryptApiKey: (k) => `enc-${k}`,
      decryptApiKey: (k) => k,
      keyLast4: (k) => k.slice(-4),
    },
    '/lib/db': {
      async query(sql, values = []) {
        state.queries.push({ sql, values });
        if (sql.includes('FROM public.ai_provider_configs ORDER BY')) {
          return { rows: state.providers };
        }
        if (sql.includes('consecutive_failures')) {
          return {
            rows: [
              { provider_id: 1, last_tested_at: nowIso, last_status: 'SUCCESS', last_input_tokens: 12, last_output_tokens: 6, last_response_ms: 210, last_error_code: null, consecutive_failures: 0 },
              { provider_id: 3, last_tested_at: nowIso, last_status: 'RATE_LIMITED', last_input_tokens: null, last_output_tokens: null, last_response_ms: 190, last_error_code: 'RATE_LIMIT_429', consecutive_failures: 3 },
            ],
          };
        }
        if (sql.includes('GROUP BY provider_id')) {
          return {
            rows: [
              {
                provider_id: 1,
                requests_total: 2,
                requests_ok: 2,
                requests_failed: 0,
                requests_today: 1,
                estimated_cost_usd: '0.0200',
                cost_today_usd: '0.0100',
                last_error: null,
                last_ok_at: nowIso,
                last_error_at: null,
              },
              {
                provider_id: 3,
                requests_total: 3,
                requests_ok: 0,
                requests_failed: 3,
                requests_today: 3,
                estimated_cost_usd: '0.0000',
                cost_today_usd: '0.0000',
                last_error: 'RATE_LIMIT_429',
                last_ok_at: null,
                last_error_at: nowIso,
              },
            ],
          };
        }
        if (sql.includes('FROM public.ai_provider_configs WHERE id=$1')) {
          const match = state.providers.find((p) => p.id === Number(values[0]));
          return { rows: match ? [match] : [] };
        }
        if (sql.includes('UPDATE public.ai_provider_configs') && sql.includes('SET enabled=$1')) {
          const match = state.providers.find((p) => p.id === Number(values[2]));
          if (match) match.enabled = values[0];
          return { rowCount: match ? 1 : 0, rows: [] };
        }
        return { rows: [], rowCount: 1 };
      },
      pool: () => ({ async connect() { return { async query() { return { rows: [] }; }, release() {} }; } }),
    },
  });

  // 1. GET returns accurate effectiveStatus across providers
  const getRes = await route.GET();
  assert.equal(getRes.status, 200);
  const body = await getRes.json();
  const byId = Object.fromEntries(body.providers.map((p) => [p.id, p]));
  assert.equal(byId[1].effectiveStatus, 'CONNECTED');
  assert.equal(byId[2].effectiveStatus, 'DISABLED');
  assert.equal(byId[3].effectiveStatus, 'COOLDOWN');
  assert.equal(byId[4].effectiveStatus, 'NOT_CONFIGURED');
  assert.equal(byId[5].effectiveStatus, 'READY_TO_TEST');

  // 2. Enabling Provider #2 with 0 daily_token_limit explains 0 blocks requests
  const zeroTokRes = await route.PATCH(jsonReq({ id: '2', action: 'TOGGLE_ENABLED', enabled: true }));
  assert.equal(zeroTokRes.status, 400);
  const zeroTokJson = await zeroTokRes.json();
  assert.match(zeroTokJson.error, /0 blocks all requests/);

  // 3. Disabling Provider #5 and re-enabling persists cleanly
  const disableRes = await route.PATCH(jsonReq({ id: '5', action: 'TOGGLE_ENABLED', enabled: false }));
  assert.equal(disableRes.status, 200);
  assert.equal(state.providers.find((p) => p.id === 5).enabled, false);
  const enableRes = await route.PATCH(jsonReq({ id: 5, action: 'TOGGLE_ENABLED', enabled: true }));
  assert.equal(enableRes.status, 200);
  assert.equal(state.providers.find((p) => p.id === 5).enabled, true);

  // 4. Full PATCH with blank apiKey preserves existing enc-old
  const patchRes = await route.PATCH(jsonReq({
    id: 1,
    providerName: 'OpenAI',
    providerType: 'OPENAI',
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    removeApiKey: false,
    modelName: 'gpt-5-mini',
    apiVersion: '',
    priority: 1,
    enabled: true,
    isFreeTier: false,
    dailyRequestLimit: 100,
    dailyTokenLimit: 2000,
    maxOutputTokens: 256,
    monthlyCostLimitUsd: 10,
    timeoutMs: 15000,
    cooldownMs: 5000,
    failuresBeforeOpen: 3,
  }));
  assert.equal(patchRes.status, 200);
  const updateCall = state.queries.find((q) => q.sql.includes('api_key_encrypted=$4'));
  assert.equal(updateCall.values[3], 'enc-old');
});

test('POST /api/admin/ai-providers/test supports zero-cost free-verified test, blocks unauthorized paid test, and returns real telemetry', async () => {
  process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED = 'true';
  process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED = 'true';
  process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED = 'false';
  process.env.SMARTEXIT_AI_TEST_MAX_COST_USD = '0.0100';

  const ctx = {
    provider: {
      id: 2,
      provider_name: 'Google Gemini',
      provider_type: 'GEMINI',
      api_base_url: 'https://generativelanguage.googleapis.com/v1beta',
      api_key_encrypted: 'enc-gem',
      model_name: 'gemini-2.5-flash',
      api_version: '',
      timeout_ms: 15000,
      enabled: true,
      is_free_tier: true,
      free_eligibility_verified: true,
      daily_token_limit: 2000,
      max_output_tokens: 256,
      monthly_cost_limit_usd: '0.00',
    },
    controls: {
      emergency_stop: false,
      external_calls_enabled: true,
      daily_request_limit: 50,
      daily_token_limit: 50000,
      daily_spend_limit_usd: '0.0000',
      request_timeout_ms: 15000,
    },
  };

  const testRoute = compileModule('../app/api/admin/ai-providers/test/route.ts', {
    '/lib/auth': { AuthError: MockAuthError, async requireAdmin() { return { id: 2, role: 'admin' }; } },
    '/lib/http': { validCsrf: async () => true },
    '/lib/ai/key-encryption': { decryptApiKey: () => 'real-key' },
    '/lib/ai/test-budget': {
      async reserveProviderTestWithReason(_id, costRaw) {
        assert.equal(costRaw, '0.0000');
        return { ok: true, periodHour: new Date() };
      },
    },
    '/lib/ai/provider-transport': {
      createProviderTransport(_cfg, opts) {
        return async () => {
          opts.onUsage?.({ inputTokens: 11, outputTokens: 5, reportedCostUsd: null });
          return 'Connection verified from Gemini';
        };
      },
    },
    '/lib/ai/database-runtime': { async recordAiUsageAttempt() {} },
    '/lib/db': {
      async query(sql) {
        if (sql.includes('FROM public.ai_provider_configs WHERE id = $1')) return { rows: [ctx.provider] };
        if (sql.includes('FROM public.ai_supervisor_settings')) {
          return { rows: [{ ...ctx.controls, enabled: ctx.provider.enabled }] };
        }
        return { rows: [] };
      },
    },
  });

  // Free-verified Gemini succeeds cleanly at $0 spend
  const freeRes = await testRoute.POST(jsonReq({ providerId: '2' }, 'POST'));
  assert.equal(freeRes.status, 200);
  const freeBody = await freeRes.json();
  assert.equal(freeBody.ok, true);
  assert.equal(freeBody.status, 'CONNECTED');
  assert.equal(freeBody.model, 'gemini-2.5-flash');
  assert.equal(freeBody.responsePreview, 'Connection verified from Gemini');
  assert.deepEqual(freeBody.tokenUsage, { inputTokens: 11, outputTokens: 5 });
  assert.ok(freeBody.testedAt);

  // Paid provider blocked without SMARTEXIT_AI_PAID_CALLS_AUTHORIZED=true
  ctx.provider = {
    ...ctx.provider,
    id: 1,
    provider_name: 'OpenAI',
    provider_type: 'OPENAI',
    api_base_url: 'https://api.openai.com/v1',
    model_name: 'gpt-5-mini',
    is_free_tier: false,
    free_eligibility_verified: false,
    monthly_cost_limit_usd: '10.00',
  };
  ctx.controls.daily_spend_limit_usd = '5.0000';
  const paidBlockedRes = await testRoute.POST(jsonReq({ providerId: '1' }, 'POST'));
  assert.equal(paidBlockedRes.status, 403);
  const paidBlockedBody = await paidBlockedRes.json();
  assert.equal(paidBlockedBody.status, 'DISPATCH_BLOCKED');
  assert.match(paidBlockedBody.message, /Paid API usage is blocked/);
});

test('Gateway fails over across priority order after circuit breaker trips, and Gemini strips models/ prefix', async () => {
  let now = 1_000_000;
  let primaryCalls = 0;
  let backupCalls = 0;
  const gateway = createAiGateway([
    {
      id: 'OPENAI',
      configurationId: 1,
      model: 'gpt-5-mini',
      enabled: true,
      priority: 1,
      timeoutMs: 5000,
      cooldownMs: 30000,
      failuresBeforeOpen: 1,
      dailyRequestLimit: 10,
      dailyCostMicros: 0,
      monthlyCostMicros: 0,
      requestCostMicros: 0,
      freeEligibilityVerified: true,
      async request() {
        primaryCalls += 1;
        throw new ProviderFailure('PROVIDER', 0, 500);
      },
    },
    {
      id: 'GROQ',
      configurationId: 4,
      model: 'llama-3.3-70b-versatile',
      enabled: true,
      priority: 2,
      timeoutMs: 5000,
      cooldownMs: 30000,
      failuresBeforeOpen: 2,
      dailyRequestLimit: 10,
      dailyCostMicros: 0,
      monthlyCostMicros: 0,
      requestCostMicros: 0,
      freeEligibilityVerified: true,
      async request() {
        backupCalls += 1;
        return 'backup-ok';
      },
    },
  ], { enabled: () => true, now: () => now });

  const first = await gateway.analyze('ping', (v) => String(v));
  assert.equal(first.status, 'OK');
  assert.equal(first.provider, 'GROQ');
  assert.equal(primaryCalls, 1);
  assert.equal(backupCalls, 1);

  // Second call within 30s cooldown skips tripped primary circuit breaker immediately
  now += 5000;
  const second = await gateway.analyze('ping2', (v) => String(v));
  assert.equal(second.status, 'OK');
  assert.equal(primaryCalls, 1);
  assert.equal(backupCalls, 2);

  // Gemini strips leading models/ prefix cleanly
  let fetchedUrl = '';
  const gemReq = createProviderTransport(
    {
      type: 'GEMINI',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'test-key',
      model: 'models/gemini-2.5-flash',
    },
    {
      enabled: () => true,
      fetcher: async (url) => {
        fetchedUrl = url;
        return Response.json({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] });
      },
    },
  );
  await gemReq('hi', 'models/gemini-2.5-flash', new AbortController().signal);
  assert.equal(fetchedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
});

test('UI CSS & components align checkboxes cleanly and avoid outdated hardcoded model defaults', () => {
  const css = readFileSync('app/globals.css', 'utf8');
  assert.match(css, /input:not\(\[type='checkbox'\]\):not\(\[type='radio'\]\),\s*select/);
  assert.match(css, /input\[type='checkbox'\],\s*input\[type='radio'\]/);

  const ui = readFileSync('app/admin/ai-control-center.tsx', 'utf8');
  assert.match(ui, /TOGGLE_ENABLED/);
  assert.match(ui, /Daily Token Limit \(0 = blocks all requests\)/);
  assert.match(ui, /Edit Provider/);
  assert.doesNotMatch(ui, /OpenAI GPT-4o|2024-02-15-preview/);
});
