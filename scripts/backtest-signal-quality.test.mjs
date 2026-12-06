import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chronologicalFoldRanges,
  resolveStructureAlignment,
  summarizeZeroOosDiagnosis,
} from './backtest-signal-quality.mjs';

test('historical replay requires timestamp-aligned directional structure evidence', () => {
  const evidence = {
    scanner_type: 'HIGH_RISK',
    side: 'SHORT',
    timeframe: '15m',
    generated_at: '2026-12-04T07:25:00.000Z',
    last_candle_close_at: '2026-12-04T07:15:00.000Z',
    structure_source: 'BINANCE_USDM_CLOSED_KLINES',
    structure_observed_at: '2026-12-04T07:25:00.000Z',
    support_lvl: '100',
    entry_price: '90',
  };
  assert.equal(resolveStructureAlignment({ ...evidence, structure_aligned: true }), true);
  assert.equal(resolveStructureAlignment({ ...evidence, structure_aligned: false }), false);
  assert.equal(resolveStructureAlignment({
    ...evidence,
    generated_at: new Date('2026-12-04T07:25:00.572Z'),
    last_candle_close_at: new Date('2026-12-04T07:15:00.999Z'),
    structure_observed_at: String(Date.parse('2026-12-04T07:25:00.572Z')),
    structure_aligned: undefined,
    scanner_type: 'STANDARD',
    support_lvl: '80',
    resistance_lvl: '100',
    entry_price: '90',
  }), true);
  assert.equal(resolveStructureAlignment({ structure_aligned: true }), null);
  assert.equal(resolveStructureAlignment({
    structure_aligned: null,
    breakout_level: '10',
    support_lvl: '9',
    resistance_lvl: '11',
    entry_price: '10',
  }), null);
  assert.equal(resolveStructureAlignment({
    ...evidence,
    structure_aligned: true,
    structure_observed_at: '2026-12-04T07:26:00.000Z',
  }), null);
  assert.equal(resolveStructureAlignment({
    ...evidence,
    structure_aligned: true,
    last_candle_close_at: '2026-12-04T07:26:00.000Z',
  }), null);
  assert.equal(resolveStructureAlignment({
    ...evidence,
    structure_aligned: true,
    structure_source: 'UNVERIFIED',
  }), null);
  assert.equal(resolveStructureAlignment({
    ...evidence,
    structure_aligned: true,
    structure_source: 'BINANCE_PUBLIC_CLOSED_KLINES',
  }), null);
  assert.equal(resolveStructureAlignment({
    ...evidence,
    structure_aligned: undefined,
    last_candle_close_at: '2026-12-04T06:45:00.000Z',
  }), null);
});

test('chronological folds cover the forward window exactly five times without overlap', () => {
  const ranges = chronologicalFoldRanges(23, 5);
  assert.equal(ranges.length, 5);
  assert.equal(ranges[0].start, 5);
  assert.equal(ranges.at(-1).end, 23);
  for (let index = 1; index < ranges.length; index += 1) {
    assert.equal(ranges[index - 1].end, ranges[index].start);
  }
});

test('zero-OOS diagnosis reports circuit breaker deadlock and keeps live trading blocked', () => {
  const deadlocked = summarizeZeroOosDiagnosis({
    outOfSampleBaseline: { verifiedTrades: 0 },
    outOfSampleProposed: { verifiedTrades: 0, profitFactor: null, expectancy: null },
    deadlockSignalIndex: 514,
    deadlockAt: '2026-11-28T09:00:00.000Z',
    rejectedByCircuitBreaker: 9422,
    statelessOosApprovals: { STANDARD: 40, HIGH_RISK: 264 },
  });
  assert.equal(deadlocked.circuitBreakerDeadlocked, true);
  assert.equal(deadlocked.deadlockSignalIndex, 514);
  assert.equal(deadlocked.liveTradingAuthorized, false);

  const insufficient = summarizeZeroOosDiagnosis({
    outOfSampleBaseline: { verifiedTrades: 20 },
    outOfSampleProposed: { verifiedTrades: 20, profitFactor: 1.5, expectancy: 0.4 },
    deadlockSignalIndex: null,
    deadlockAt: null,
    rejectedByCircuitBreaker: 0,
    statelessOosApprovals: { STANDARD: 10, HIGH_RISK: 10 },
  });
  assert.equal(insufficient.circuitBreakerDeadlocked, false);
  assert.equal(insufficient.liveTradingAuthorized, false);
});
