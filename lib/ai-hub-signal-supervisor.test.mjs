import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAiHubHighRiskSignalId,
  getAiHubSignalId,
  requestAiHubHighRiskSignalAdvisories,
  requestAiHubSignalAdvisories,
} from './ai-hub-signal-supervisor.ts';

function makeCandidate(overrides = {}) {
  const lastCandleCloseAt = new Date(Date.now() - 60_000).toISOString();
  return {
    symbol: 'BTCUSDT',
    baseAsset: 'BTC',
    quoteAsset: 'USDT',
    marketRank: [],
    price: 103,
    priceChangePercent24h: 2,
    quoteVolume24h: 100_000_000,
    timeframe: '15m',
    lastCandleCloseAt,
    supertrend: { direction: 'BULLISH', atr: 2, period: 10, multiplier: 3 },
    ema: {
      ema9: 104, ema20: 101, ema50: 100, ema100: 98, ema200: 95,
      direction: 'BULLISH',
    },
    indicators: {
      rsi14: 55, macdLine: 1, macdSignal: 0.8, macdHistogram: 0.2,
      adx14: 30, rollingVwap20: 99,
    },
    research: {},
    supportResistance: { support: 95, resistance: 130, source: 'COMPLETED_CANDLE_SWINGS' },
    structureReversalConfirmed: false,
    relativeVolume: 1.5,
    newsSentiment: { status: 'UNAVAILABLE', source: null, updatedAt: null },
    socialSentiment: { status: 'UNAVAILABLE', source: null, updatedAt: null },
    score: { value: 95, coverage: 1, contributions: [] },
    side: 'LONG',
    status: 'READY',
    setup: {
      entryPrice: 102, initialStop: 100, tp1: 108, tp2: 114, tp3: 120,
    },
    warnings: [],
    rationale: 'Test fixture',
    ...overrides,
  };
}

function makeHighRiskCandidate(overrides = {}) {
  const lastCandleCloseAt = new Date(Date.now() - 60_000).toISOString();
  return {
    signalKey: 'a'.repeat(64),
    symbol: 'BTCUSDT',
    timeframe: '5m',
    side: 'LONG',
    score: 95,
    entryPrice: 102,
    entryZoneLow: 101.5,
    entryZoneHigh: 102.5,
    stop: 100,
    tp1: 104,
    tp2: 106,
    tp3: 108,
    lastPrice: 102,
    candleOpenAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    lastCandleCloseAt,
    context: {
      rsi: 58,
      relativeVolume: 1.8,
      quoteVolume24h: 100_000_000,
      atr: 1,
      ema9: 102,
      ema20: 101,
      macdLine: 0.4,
      macdSignal: 0.2,
      macdHistogram: 0.2,
      vwap: 101.5,
      adx: 24,
      supertrend: 'BULLISH',
      btcDirection: 'BULLISH',
      breakoutLevel: 100,
      structureAligned: true,
      warning: 'HIGH RISK · informational only; no order is placed.',
    },
    ...overrides,
  };
}

function authorizedEnv(overrides = {}) {
  return {
    VERCEL_ENV: 'preview',
    SMARTEXIT_AI_HUB_SIGNAL_SUPERVISOR_ENABLED: 'true',
    SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'true',
    SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED: 'true',
    SMARTEXIT_AI_HUB_DAILY_SPEND_LIMIT_USD: '1',
    AI_GATEWAY_URL: 'https://smartexit-ai-hub.vercel.app',
    AI_GATEWAY_API_KEY: 'test-key',
    ...overrides,
  };
}

test('paid usage remains fail-closed unless Staging owner authorization and a positive limit exist', async () => {
  const candidate = makeCandidate();
  let fetchCount = 0;
  const disabledBudget = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv({ SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED: 'false' }),
    fetcher: async () => {
      fetchCount += 1;
      throw new Error('fetch must not run');
    },
  });
  const zeroLimit = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv({ SMARTEXIT_AI_HUB_DAILY_SPEND_LIMIT_USD: '0' }),
    fetcher: async () => {
      fetchCount += 1;
      throw new Error('zero budget must not call');
    },
  });
  const highRiskDisabled = await requestAiHubHighRiskSignalAdvisories(
    [makeHighRiskCandidate()],
    {
      env: authorizedEnv({ SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED: 'false' }),
      fetcher: async () => {
        fetchCount += 1;
        throw new Error('high-risk paid usage must not call');
      },
    },
  );

  assert.equal(fetchCount, 0);
  assert.equal(disabledBudget?.get(getAiHubSignalId(candidate))?.source, 'AI_HUB_GATE');
  assert.equal(zeroLimit?.get(getAiHubSignalId(candidate))?.source, 'AI_HUB_GATE');
  assert.equal(
    disabledBudget?.get(getAiHubSignalId(candidate))?.reason,
    'PAID_USAGE_NOT_AUTHORIZED',
  );
  assert.equal(zeroLimit?.get(getAiHubSignalId(candidate))?.reason, 'PAID_USAGE_NOT_AUTHORIZED');
  assert.equal(
    highRiskDisabled?.get(getAiHubHighRiskSignalId(makeHighRiskCandidate()))?.reason,
    'PAID_USAGE_NOT_AUTHORIZED',
  );
});

test('only sends a fresh technical shortlist to the fixed Hub Supervisor endpoint', async () => {
  const candidate = makeCandidate();
  const id = getAiHubSignalId(candidate);
  let requestUrl;
  let requestOptions;
  const decisions = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv(),
    fetcher: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      const body = JSON.parse(options.body);
      assert.equal(body.signals.length, 1);
      assert.equal(body.signals[0].id, id);
      assert.equal(body.signals[0].direction, 'BUY');
      assert.ok(body.signals[0].evidence.some((item) => item.includes('BTC regime: BULLISH')));
      return new Response(JSON.stringify({
        request_id: 'req-123',
        decisions: [{
          id,
          decision: 'APPROVE',
          quality_score: 91,
          evidence: ['Evidence reviewed'],
          risks: [],
        }],
        shadow_mode: true,
        provider: 'Gemini Primary',
        provider_type: 'GEMINI',
        model: 'gemini-example',
      }), { status: 200 });
    },
  });

  assert.equal(requestUrl, 'https://smartexit-ai-hub.vercel.app/api/v1/signals/supervisor');
  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.redirect, 'error');
  assert.equal(requestOptions.headers.Authorization, 'Bearer test-key');
  assert.equal(decisions?.get(id)?.source, 'AI_HUB');
  assert.equal(decisions?.get(id)?.decision, 'APPROVE');
  assert.equal(decisions?.get(id)?.shadow_mode, true);
});

test('batches complete High-Risk evidence using the same fail-closed Supervisor contract', async () => {
  const candidate = makeHighRiskCandidate();
  const id = getAiHubHighRiskSignalId(candidate);
  let requestUrl;
  const decisions = await requestAiHubHighRiskSignalAdvisories([candidate], {
    env: authorizedEnv(),
    fetcher: async (url, options) => {
      requestUrl = url;
      const body = JSON.parse(options.body);
      assert.equal(body.signals.length, 1);
      assert.equal(body.signals[0].id, id);
      assert.equal(body.signals[0].direction, 'BUY');
      assert.ok(body.signals[0].evidence.some((item) => item.includes('HIGH RISK')));
      assert.ok(body.signals[0].evidence.some((item) => item.includes('BTC regime: BULLISH')));
      return new Response(JSON.stringify({
        request_id: 'req-high-risk',
        decisions: [{
          id,
          decision: 'WAIT',
          quality_score: 72,
          evidence: ['High-Risk setup needs confirmation'],
          risks: ['Short timeframe volatility'],
        }],
        shadow_mode: true,
        provider: 'Gemini Secondary',
        provider_type: 'GEMINI',
        model: 'gemini-example',
      }), { status: 200 });
    },
  });

  assert.equal(requestUrl, 'https://smartexit-ai-hub.vercel.app/api/v1/signals/supervisor');
  assert.equal(decisions?.get(id)?.source, 'AI_HUB');
  assert.equal(decisions?.get(id)?.decision, 'WAIT');
  assert.equal(decisions?.get(id)?.shadow_mode, true);
});

test('stale evidence and incomplete Hub responses cannot produce an approval', async () => {
  const stale = makeCandidate({
    lastCandleCloseAt: new Date(Date.now() - 16 * 60_000).toISOString(),
  });
  let fetchCount = 0;
  const staleDecisions = await requestAiHubSignalAdvisories([stale], 'BULLISH', {
    env: authorizedEnv(),
    fetcher: async () => {
      fetchCount += 1;
      throw new Error('stale signals must not be sent');
    },
  });
  assert.equal(fetchCount, 0);
  assert.equal(staleDecisions?.get(getAiHubSignalId(stale))?.source, 'AI_HUB_GATE');

  const candidate = makeCandidate();
  const id = getAiHubSignalId(candidate);
  const incomplete = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv(),
    fetcher: async () => new Response(JSON.stringify({
      request_id: 'req-456',
      decisions: [{
        id: 'different-signal',
        decision: 'APPROVE',
        quality_score: 99,
        evidence: ['Not the requested signal'],
        risks: [],
      }],
      shadow_mode: true,
    }), { status: 200 }),
  });
  assert.equal(incomplete?.get(id)?.source, 'AI_HUB_GATE');
  assert.equal(incomplete?.get(id)?.reason, 'AI_HUB_RESPONSE_INCOMPLETE');
});

test('feature flag is staging-only and disabled by default', async () => {
  const candidate = makeCandidate();
  let fetchCount = 0;
  const production = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv({ VERCEL_ENV: 'production' }),
    fetcher: async () => {
      fetchCount += 1;
      throw new Error('production must not call the Hub');
    },
  });
  const disabled = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: {},
    fetcher: async () => {
      fetchCount += 1;
      throw new Error('disabled feature must not call the Hub');
    },
  });

  assert.equal(fetchCount, 0);
  assert.equal(production, null);
  assert.equal(disabled, null);
});


test('authorized verified-free usage forwards shortlisted signals even when paid usage is disabled', async () => {
  const candidate = makeCandidate();
  const id = getAiHubSignalId(candidate);
  assert.ok(id);
  let called = 0;
  const result = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv({
      SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED: 'false',
      SMARTEXIT_AI_HUB_DAILY_SPEND_LIMIT_USD: '0',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    }),
    fetcher: async () => {
      called += 1;
      return new Response(JSON.stringify({
        request_id: 'req-free-1',
        decisions: [{
          id,
          decision: 'APPROVE',
          quality_score: 91,
          evidence: ['Verified free Hub call'],
          risks: [],
        }],
        shadow_mode: true,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(called, 1);
  assert.equal(result?.get(id)?.source, 'AI_HUB');
  assert.equal(result?.get(id)?.decision, 'APPROVE');
});

test('retries HTTP 429 with backoff and deduplicates repeated signal IDs', async () => {
  const candidate = makeCandidate();
  const id = getAiHubSignalId(candidate);
  assert.ok(id);
  let calls = 0;
  const result = await requestAiHubSignalAdvisories([candidate, candidate], 'BULLISH', {
    env: authorizedEnv({ SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true' }),
    fetcher: async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.equal(body.signals.length, 1);
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0.01' } });
      }
      return new Response(JSON.stringify({
        request_id: 'req-retry-ok',
        decisions: [{
          id,
          decision: 'APPROVE',
          quality_score: 88,
          evidence: ['Recovered after 429 backoff'],
          risks: [],
        }],
        shadow_mode: true,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(calls, 2);
  assert.equal(result?.get(id)?.source, 'AI_HUB');
  assert.equal(result?.get(id)?.decision, 'APPROVE');
});

test('fails closed to AI_HUB_HTTP_429 WAIT after exhausting 429 retries', async () => {
  const candidate = makeCandidate({ symbol: 'ETHUSDT' });
  const id = getAiHubSignalId(candidate);
  assert.ok(id);
  let calls = 0;
  const result = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv({ SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true' }),
    fetcher: async () => {
      calls += 1;
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0.01' } });
    },
  });
  assert.equal(calls, 3);
  assert.equal(result?.get(id)?.source, 'AI_HUB_GATE');
  assert.equal(result?.get(id)?.reason, 'AI_HUB_HTTP_429');
});

test('skips retry and returns AI_HUB_SIGNAL_EXPIRED if signal expires during 429 backoff', async () => {
  const candidate = makeCandidate({ symbol: 'SOLUSDT' });
  const id = getAiHubSignalId(candidate);
  assert.ok(id);
  let calls = 0;
  let fakeNow = Date.parse(candidate.lastCandleCloseAt) + 14 * 60_000 + 55_000;
  const result = await requestAiHubSignalAdvisories([candidate], 'BULLISH', {
    env: authorizedEnv({ SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true', SMARTEXIT_AI_HUB_RPM_LIMIT: '5' }),
    now: () => fakeNow,
    fetcher: async () => {
      calls += 1;
      fakeNow += 20_000;
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '10' } });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result?.get(id)?.source, 'AI_HUB_GATE');
  assert.equal(result?.get(id)?.reason, 'AI_HUB_SIGNAL_EXPIRED');
});
