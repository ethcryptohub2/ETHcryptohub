import test from 'node:test';
import assert from 'node:assert/strict';
import { insertSignal, defaultNotificationSystemSettings } from '../lib/notifications.ts';
import { executionSideEffectsForPersistedSignals } from '../lib/scanner-scheduler.ts';
import { dispatchDemoExecution } from '../lib/trading-execution.ts';

const advisory = {
  source: 'AI_HUB',
  decision: 'APPROVE',
  quality_score: 90,
  evidence: ['Deterministic fixture.'],
  risks: [],
  shadow_mode: true,
  latency_ms: 1,
  request_id: 'research-fixture',
};

function readyCandidate(provider) {
  return {
    symbol: 'ETHUSDT',
    dataProvider: provider,
    baseAsset: 'ETH',
    quoteAsset: 'USDT',
    marketRank: [],
    price: 100,
    priceChangePercent24h: 1.2,
    quoteVolume24h: 50_000_000,
    timeframe: '15m',
    lastCandleCloseAt: new Date().toISOString(),
    supertrend: { direction: 'BULLISH', atr: 1, period: 10, multiplier: 3 },
    ema: { ema9: 99.8, ema20: 99.2, ema50: 98.5, ema100: 98, ema200: 97, direction: 'BULLISH' },
    indicators: {
      rsi14: 58,
      macdLine: 0.4,
      macdSignal: 0.2,
      macdHistogram: 0.2,
      adx14: 24,
      rollingVwap20: 99.5,
    },
    research: {},
    supportResistance: { support: 98, resistance: 104, source: 'COMPLETED_CANDLE_SWINGS' },
    structureReversalConfirmed: true,
    relativeVolume: 1.8,
    newsSentiment: { status: 'UNAVAILABLE', source: null, updatedAt: null },
    socialSentiment: { status: 'UNAVAILABLE', source: null, updatedAt: null },
    score: { value: 95, coverage: 1, contributions: [] },
    side: 'LONG',
    status: 'READY',
    setup: { entryPrice: 100, initialStop: 99, tp1: 101, tp2: 102, tp3: 103 },
    rationale: 'Deterministic research fixture.',
    warnings: [],
  };
}

function recordingClient() {
  const statements = [];
  return {
    statements,
    async query(sql, params) {
      const text = String(sql);
      statements.push({ text, params });
      if (text.includes("to_regclass('public.signal_quality_settings')")) {
        return { rowCount: 1, rows: [{ present: true }] };
      }
      if (text.includes('FROM public.signal_quality_settings')) {
        return {
          rowCount: 1,
          rows: [{
            enabled: false,
            shadow_mode: false,
            customer_enforcement_enabled: false,
            minimum_quality_score: 60,
            minimum_risk_reward: 2,
            maximum_approved_daily: 5,
            maximum_consecutive_losses: 2,
            reduced_risk_multiplier: 0.5,
            symbol_cooldown_minutes: 30,
          }],
        };
      }
      if (text.includes("to_regclass('public.scanner_candidate_snapshots')")) {
        return { rowCount: 1, rows: [{ present: true }] };
      }
      if (text.includes('FROM public.scanner_candidate_snapshots')) {
        return {
          rowCount: 1,
          rows: [{
            candidate_json: {
              supertrend: { direction: 'BULLISH' },
              ema: { direction: 'BULLISH' },
            },
          }],
        };
      }
      if (text.includes('INSERT INTO public.signal_quality_decisions')) {
        return { rowCount: 1, rows: [{ id: '41' }] };
      }
      if (text.includes('INSERT INTO public.market_signals')) {
        return { rowCount: 1, rows: [{ id: '8801' }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
}

test('a READY non-Binance research candidate persists without execution or Square posting', async () => {
  const settings = defaultNotificationSystemSettings();
  for (const provider of ['BYBIT_PUBLIC', 'OKX', 'GATEIO_PUBLIC']) {
    const client = recordingClient();
    const id = await insertSignal(client, readyCandidate(provider), settings, advisory);
    assert.equal(id, '8801', provider);
    const marketInsert = client.statements.find((statement) => statement.text.includes('INSERT INTO public.market_signals'));
    const eventInsert = client.statements.find((statement) => statement.text.includes('INSERT INTO public.signal_events'));
    const snapshotInsert = client.statements.find((statement) => statement.text.includes('INSERT INTO public.signal_research_snapshots'));
    const qualityInsert = client.statements.find((statement) => statement.text.includes('INSERT INTO public.signal_quality_decisions'));
    assert.ok(marketInsert, provider);
    assert.ok(eventInsert, provider);
    assert.ok(snapshotInsert, provider);
    assert.ok(qualityInsert, provider);
    const expectedExchange = provider === 'BYBIT_PUBLIC' ? 'BYBIT' : provider === 'GATEIO_PUBLIC' ? 'GATEIO' : 'OKX';
    assert.equal(marketInsert.params[18], expectedExchange);
    assert.equal(marketInsert.params[20], false, provider);
    assert.equal(JSON.parse(eventInsert.params[5]).executionEligible, false, provider);
    assert.equal(client.statements.some((statement) => /square_post|publishSquarePost/i.test(statement.text)), false);
  }

  assert.deepEqual(executionSideEffectsForPersistedSignals([], false), {
    squareSignalIds: [],
    demoSignalIds: [],
  });
  delete process.env.DEMO_ORDER_DISPATCH_ENABLED;
  delete process.env.SMARTEXIT_CUSTOMER_DEMO_AUTO_EXECUTION_ENABLED;
  await dispatchDemoExecution(['8801']);
});

test('Binance persistence is execution-eligible only after the Binance validation path', async () => {
  const client = recordingClient();
  const id = await insertSignal(client, readyCandidate('BINANCE'), defaultNotificationSystemSettings(), advisory);
  assert.equal(id, '8801');
  const marketInsert = client.statements.find((statement) => statement.text.includes('INSERT INTO public.market_signals'));
  assert.equal(marketInsert.params[18], 'BINANCE');
  assert.equal(marketInsert.params[20], true);
  assert.deepEqual(executionSideEffectsForPersistedSignals(['8801'], false), {
    squareSignalIds: ['8801'],
    demoSignalIds: ['8801'],
  });
  assert.deepEqual(executionSideEffectsForPersistedSignals(['8801'], true).demoSignalIds, []);
});
